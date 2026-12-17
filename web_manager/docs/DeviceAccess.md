# Ghép nối, chia sẻ thiết bị và MQTTS trực tiếp

Mã:
- `server/services/deviceAccess/` (policy, service, singleton)
- `server/controllers/deviceAccess.controller.js`
- `server/services/mqttProvisioning/` (cấp chứng chỉ qua PKI service + Broker Registry,
  xem `docs/MQTT_PROVISIONING.md` ở thư mục gốc)
- migration `20261217100000_device_access.js`
- Test: `test/deviceAccess.test.js`.

Giao diện: `/mqtt/device/control`, có các nút "+ Thêm thiết bị", "Nhận lời mời",
"MQTTS trực tiếp" và thẻ "Chia sẻ" của từng thiết bị.

## Vai trò

| vai trò | xem trạng thái | điều khiển, lịch, relay | mời / thu hồi | chuyển sở hữu |
|---|---|---|---|---|
| view | ✓ | | | |
| control | ✓ | ✓ | | |
| manager | ✓ | ✓ | mời view/control, thu hồi vai trò thấp hơn | |
| owner | ✓ | ✓ | ✓ | ✓ |

- Chủ sở hữu vẫn được lưu ở `mqtt_microservice.mqtt_user`, nên mã cũ vẫn chạy.
- Các vai trò khác lưu ở `device_access`.
- Vai trò `view` không bao giờ nhận được `mqtt_pass`.

## Ghép nối (chứng minh sở hữu)

`POST /api/device-access/pair {mqtt_id, mqtt_pub, mqtt_sub, mqtt_pass, content, room_id?}`

1. Máy chủ gửi `{"com":2,"pa":…}` tới `mqtt_sub` và chờ thiết bị trả lời trong 8 s.
2. Kết quả:
   - Trả lời đúng: thiết bị thuộc tài khoản (owner). Nếu có `room_id` thì gán phòng.
   - Sai mật khẩu: 403.
   - Không trả lời: 504.
   - Thiết bị đã thuộc tài khoản khác: 409. Chủ cũ phải chuyển quyền hoặc gỡ thiết bị.
3. Mọi lần thử đều được ghi vào `device_pairings`.

## Chia sẻ

- `invite {mqtt_microservice_id, role, invitee_hint?, ttl_days?}` trả về `token`
  **một lần**. Chỉ SHA-256 của token được lưu. Hạn mặc định 7 ngày.
- `accept {token}`: không bao giờ hạ vai trò đang có. Kiểm tra lại người mời còn
  quyền hay không.
- `transfer`: là lời mời với vai trò owner. Khi được chấp nhận:
  - chủ cũ bị thu hồi quyền;
  - các lời mời đang chờ bị hủy;
  - mỗi thiết bị chỉ có một lời mời chuyển quyền mở tại một thời điểm.
- Endpoint khác: `revoke {mqtt_microservice_id, account_key}`, `leave`, `members`,
  `invite/cancel`.

## Broker: MQTTS trực tiếp cho tài khoản (mục 10)

Chứng chỉ client của tài khoản (`services/deviceAccess/accountCredentials.js`):

- **Tự cấp khi ghép nối thiết bị** (`pair` trả thêm `mqtt: {issued, created, clientId}`),
  hoặc cấp bằng tay với `POST /api/device-access/mqtt-credentials {rotate?}`.
  Chứng chỉ ECDSA P-256 có CN `acc_<admin|customer>_<id>`: web_manager sinh khóa, PKI
  service ký CSR, Broker Registry đăng ký; chỉ báo thành công khi broker xác nhận (ACTIVE).
- **Khóa được web_manager giữ** (niêm phong AES-256-GCM bằng `PROVISIONING_SEAL_KEY`
  trong bảng `mqtt_client_provisioning`). `rotate: true` cấp khóa mới và ngắt ngay phiên
  đang dùng chứng chỉ cũ. Sau khi đăng nhập
  (ở bất kỳ trình duyệt nào), trang gọi `POST /api/device-access/mqtt-credentials/get`
  để lấy client ID, CA, chứng chỉ và địa chỉ broker. Khóa riêng chỉ được trả khi gửi
  `include_key: true` (lúc người dùng bấm tải); mỗi lần tải đều ghi log.
- Trình duyệt chỉ lưu phần công khai trong `localStorage` (`mqttAccountCredentials`,
  gắn với tài khoản đang đăng nhập), **không lưu khóa riêng**.
- Địa chỉ broker trả cho client: `MQTT_PUBLIC_HOST`/`MQTT_PUBLIC_PORT`, mặc định
  `MQTT_HOST`/`MQTT_PORT`.
- Trang web không tự kết nối mqtts được: broker chỉ mở TCP, và JS không gắn được chứng
  chỉ client vào kết nối. Chứng chỉ dùng cho MQTTX, mosquitto hoặc chương trình riêng
  (nút "Tải cấu hình (JSON)" có sẵn host, port, client ID, CA, chứng chỉ, khóa).

Rule ACL của tài khoản (`source: web_manager/device_access`) được tính lại sau mỗi lần
ghép nối, chia sẻ, thu hồi hoặc xóa thiết bị:

- subscribe `pub_c/<id>` của mọi thiết bị tài khoản được xem;
- publish `sub_c/<id>` của thiết bị có quyền `control` trở lên.

Rule của thiết bị hay dịch vụ khác trùng clientId không bao giờ bị ghi đè.
Rule được gửi tới Broker Registry API (HTTPS + mTLS); web_manager không đọc/ghi
`mqtt_acl.json`. `broker-sync` dùng để đồng bộ lại thủ công, ví dụ khi Broker Registry
không truy cập được lúc chia sẻ (`BROKER_REGISTRY_URL`).

Broker (MqttBroker1885 và AedesBroker) kiểm tra lại ACL subscribe khi chuyển tiếp mỗi
bản tin tới client `acc_*`. Nhờ vậy, quyền bị thu hồi có hiệu lực ngay cả khi client
vẫn đang kết nối.

## Giới hạn đã biết

- Thu hồi quyền **không đổi mật khẩu thiết bị** (`pa`). Người từng có quyền
  `control` biết `pa` vẫn điều khiển được qua LAN. Muốn chặn hẳn, hãy đổi mật khẩu
  thiết bị (com đổi mật khẩu của firmware), rồi cập nhật lại bằng `pair`.
- Ai lấy được token đăng nhập của tài khoản cũng tải được khóa riêng MQTTS (giống như
  họ đã điều khiển được thiết bị qua API). Khi nghi lộ token: đăng xuất mọi phiên và cấp lại chứng chỉ.
- Cấp lại chứng chỉ không ngắt kết nối đang mở; chứng chỉ cũ chỉ bị từ chối ở lần
  kết nối sau.
- Endpoint cũ `registerDeviceMqtt` (trang cài WiFi) vẫn chưa yêu cầu chứng minh sở hữu.
  Thêm thiết bị qua nút "+ Thêm thiết bị" thì có kiểm tra.
- Tự động hóa của mqttClient chạy theo điều kiện không kiểm tra lại quyền bị thu hồi;
  chạy tay (`run`) thì có kiểm tra.

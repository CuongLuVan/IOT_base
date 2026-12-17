# Home Assistant (MQTT Discovery)

Mã: `server/services/integrations/homeAssistant.js` (ánh xạ thuần),
`haBridge.js` (cầu nối), `index.js` (khởi động theo `.env`). Test: `test/homeAssistant.test.js`.

**Chưa kiểm chứng với Home Assistant thật.** Test chỉ kiểm tra payload và luồng
bằng broker giả. Cần chạy với HA + mqttBroker để xác nhận entity xuất hiện và bật/tắt được.

## Cách hoạt động

HA **không** dùng topic của thiết bị (`pub_c/…`, `sub_c/…`), vì các topic đó mang
mật khẩu thiết bị `pa` và định dạng firmware. web_manager đóng vai trò cầu nối:

| topic | chiều | nội dung |
|---|---|---|
| `homeassistant/switch/iot_<id>/p<n>/config` | bridge → HA, retained | 1 switch / kênh relay (DeviceIOT 2, 8266 1) |
| `homeassistant/sensor/iot_<id>/<key>/config` | bridge → HA, retained | nhiệt độ, độ ẩm; bụi: AQI/PM; đếm người: khoảng cách/lượt; có `pw`: công suất/điện áp/dòng/kWh |
| `iot/ha/iot_<id>/state` | bridge → HA, retained | `{"port":3,"temperature":27.5,...}` |
| `iot/ha/iot_<id>/availability` | bridge → HA, retained | `{"state":"online"}`; offline sau 3 phút không có trạng thái |
| `iot/ha/iot_<id>/set/p<n>` | HA → bridge | `{"state":"ON","timestamp":…,"nonce":…}` → `{"com":1,"value":…,"mask":…}` tới thiết bị |
| `homeassistant/status` | HA → bridge | `online` → gửi lại discovery |

- Thiết bị được công khai = các thiết bị tài khoản `HA_ACCOUNT` sở hữu hoặc được chia sẻ.
- Quyền `view` chỉ có cảm biến. Quyền `control` trở lên mới có switch.
- Thu hồi chia sẻ → entity bị xóa khỏi HA (config rỗng, retained) trong vòng 60 s.
- Phải có `timestamp`/`nonce`: broker chặn bản tin JSON thiếu hai trường này, và chặn
  bản tin không phải JSON lặp lại trong 60 s. `command_template` của switch tự sinh
  hai trường đó, nên HA phải có đồng hồ đúng (lệch ≤ `maxSkewSeconds`).

## Cấu hình

`.env` web_manager:

```
HA_DISCOVERY=true
HA_ACCOUNT=customer_12
HA_MANAGE_ACL=true            # tự thêm topic vào ACL broker (qua Broker Registry API)
HA_CLIENT_ID=home_assistant   # clientId HA dùng khi kết nối broker
# HA_DISCOVERY_PREFIX=homeassistant  HA_BASE_TOPIC=iot/ha
```

ACL cần có (nếu không dùng `HA_MANAGE_ACL`). Broker lấy rule **cuối cùng** khớp
clientId, nên phải thêm vào rule `web_manager` đang có, không tạo rule mới:

```json
{"clientId":"web_manager","publish":["…","homeassistant/#","iot/ha/#"],"subscribe":["…","iot/ha/+/set/+","homeassistant/status"]}
{"clientId":"home_assistant","publish":["iot/ha/+/set/+","homeassistant/status"],"subscribe":["homeassistant/#","iot/ha/#"]}
```

Broker dùng mTLS. Cấp chứng chỉ cho `home_assistant` theo `mqttBroker/certs/CERTIFICATE_SETUP.md`,
thêm nó vào `mqtt_device_certs.json`. Trong HA: Settings → Devices → MQTT → cấu hình
broker `mqtts://<host>:1885`, CA, client cert/key, client ID `home_assistant`, bật discovery.

Nếu bật `enableMessageAuthentication` (HMAC) trên broker, HA không ký được bản tin.
Khi đó cần tắt HMAC cho client này. `ignoreTopics` chỉ so khớp chính xác, không dùng wildcard.

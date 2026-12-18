# Chống sao chép danh tính thiết bị IoT (cloned identity)

## 1. Tình huống và giới hạn cần nói rõ

Kẻ tấn công đọc flash/EEPROM của một thiết bị thật rồi chép **firmware, private key,
certificate, HMAC key, topic và clientId** sang thiết bị khác.

Từ góc nhìn broker, hai thiết bị này **giống hệt nhau về mặt mật mã**:

| Kiểm tra | Bản sao có qua không? |
|---|---|
| mTLS (chứng minh sở hữu private key trong TLS handshake) | Có — cùng key |
| Fingerprint certificate đã đăng ký, chưa thu hồi | Có — cùng cert |
| HMAC từng message (`mqtt_message_auth.json`) | Có — cùng HMAC key |
| ACL theo clientId | Có — cùng clientId |
| Challenge-response mới (mục 4) | **Có** — cùng HMAC key |

> **Challenge-response dùng key đã bị sao chép không phân biệt được hai thiết bị.**
> Nó chỉ chứng minh "bên trả lời đang giữ key, ngay bây giờ, trong phiên này"
> (chống phát lại gói tin cũ), không chứng minh "bên trả lời là thiết bị nào".

Vì vậy hệ thống làm 3 việc:

1. **Phát hiện bằng hành vi**: hai bên giữ cùng danh tính cùng sống, luân phiên
   phiên, hoặc bộ đếm không đồng nhất.
2. **Không khóa nhầm**: không tự ngắt phiên đang chạy, không tự cách ly (mặc định);
   cảnh báo để quản trị viên quyết định.
3. **Thu hồi và khôi phục có kiểm soát** khi đã xác nhận bị lộ.

Biện pháp duy nhất phân biệt được bằng mật mã là **key không thể sao chép**
(mục 8) — cần thay đổi phần cứng/firmware, nằm ngoài phạm vi thay đổi này
(không sửa `DeviceIOT`, `DeviceIOT8266`).

## 2. Kiến trúc (các module chạy trên server riêng được)

```
 ESP / service ──MQTTS(mTLS)──► Broker (MqttBroker1885.js)
                                  ├─ registry/identityGuard.js     phát hiện, trạng thái, lịch sử
                                  ├─ registry/identityChallenge.js challenge-response
                                  ├─ mqtt_identity_guard.json       cấu hình
                                  ├─ mqtt_identity_state.json       trạng thái (không chứa bí mật)
                                  └─ Registry API :BROKER_REGISTRY_PORT (HTTPS+mTLS, scope broker:identity)
                                              ▲
 admin (React) ──HTTPS/JWT──► web_manager ────┘  services/mqttProvisioning/remoteClients.js
                                  └─ PKI service (thu hồi serial khi xác nhận bị lộ)
```

- web_manager **không** đọc/ghi file của broker; mọi thao tác đi qua Registry API
  (mTLS, CN `web_manager` cần scope `broker:identity` trong `BROKER_REGISTRY_POLICY`,
  xem `mqttBroker/registry/policy.example.json`).
- `mqtt_identity_state.json` được đọc lại theo mtime ở mỗi lần kết nối; một tiến
  trình khác (registry riêng) cách ly/thu hồi thì broker áp dụng ngay ở lần kết nối
  sau, và vòng quét `BROKER_SESSION_SWEEP_MS` (mặc định 30 s) ngắt phiên đang chạy.
- Lịch sử/cảnh báo lưu ở `mqttBroker/registry-data/identity-guard.json` (đã gitignore).
- Nhiều broker chạy song song: mỗi broker chỉ thấy phiên của nó; trạng thái
  cách ly/thu hồi dùng chung qua file/registry. Phát hiện trùng phiên giữa hai
  broker khác nhau cần store dùng chung (chưa làm — ghi nhận ở mục 9).

## 3. Chính sách kết nối trùng clientId

Kiểm tra chạy **sau** khi chứng chỉ/mật khẩu đã hợp lệ (người lạ không dò được trạng thái):

| Tình huống | Quyết định | Sự kiện |
|---|---|---|
| Không có phiên nào của clientId | Cho phép | `connected` |
| Có phiên, nhưng phiên đó im lặng ≥ `keepalive × staleFactor` (1,5 theo chuẩn MQTT; keepalive=0 → `defaultStaleSeconds`) | Cho phép, broker thay phiên cũ | `stale_takeover` (info) |
| Có phiên **đang hoạt động** | **Từ chối phiên MỚI** (CONNACK not authorized), phiên cũ giữ nguyên | `duplicate_rejected` (warning) |
| Danh tính bị cách ly / thu hồi | Từ chối | `blocked` |

- Từ chối vì trùng **không** tính là lỗi brute-force (không khóa thiết bị thật).
- "Hoạt động" = broker nhận PINGREQ/PUBLISH/SUBSCRIBE/PUBACK… từ phiên đó.

**Reconnect hợp lệ** (khởi động lại, mất Wi-Fi, TCP treo nửa vời): phiên cũ không
gửi gì nữa → tối đa sau `keepalive × 1,5` kết nối mới được nhận. Trong khoảng đó
các lần thử bị từ chối nhưng **không sinh cảnh báo** (test
`legit reconnect storm ... no clone alert`).

**Nghi sao chép** chỉ khi có bằng chứng:

| Lý do | Điều kiện | Mức |
|---|---|---|
| `concurrent_sessions` | ≥ `duplicateThreshold` lần bị từ chối trong `windowSeconds`, **và** phiên đang chạy vẫn gửi gói tin *sau* lần từ chối đầu tiên (thiết bị đã khởi động lại thì không thể) | critical |
| `session_flapping` | ≥ `flapThreshold` phiên trong cửa sổ, từ ≥ 2 địa chỉ, có quay lại địa chỉ cũ (A, B, A…) | warning |
| `counter_regression` | bộ đếm challenge không tăng (mục 4) | critical |

Phiên đang chạy chưa chắc là thiết bị thật — cảnh báo hiển thị cả hai địa chỉ để
quản trị viên đối chiếu. `autoQuarantine` (mặc định `false`) chỉ nên bật khi chấp
nhận rủi ro khóa nhầm.

## 4. Challenge-response chống phát lại

```
broker → _identity/<clientId>/challenge   {"v":1,"alg":"hmac-sha256","sid":"<phiên>","nonce":"<32 hex>","exp":<ms>}
thiết bị → _identity/<clientId>/response  {"v":1,"sid":"<phiên>","nonce":"<như trên>","counter":<uint>,"mac":"<64 hex>"}
mac = HMAC-SHA256(HMAC key, "iot-identity-v1|" + clientId + "|" + sid + "|" + nonce + "|" + counter)
```

- Nonce ngẫu nhiên 128 bit, **dùng một lần**, gắn với phiên (`sid`), hết hạn sau
  `timeoutSeconds`. Gói trả lời bị ghi lại rồi phát lại → `challenge_replay`.
- So sánh MAC bằng `timingSafeEqual`; key đọc từ `mqtt_message_auth.json` lúc dùng, không log.
- Chủ đề `_identity/...` thuộc broker: client chỉ được subscribe challenge **của chính nó**,
  chỉ được publish response **của chính nó**; response không được chuyển tiếp cho ai
  (kể cả subscriber `#`). Không cần sửa ACL.
- `counter`: mỗi thiết bị tự lưu và tăng bộ đếm. Hai thiết bị dùng chung danh tính
  sẽ có bộ đếm lệch nhau → `counter_regression`. Xóa bộ nhớ thiết bị cũng gây ra
  điều này ⇒ chỉ cảnh báo, không tự khóa.
- Chế độ (`mqtt_identity_guard.json` → `challenge`): `off` (mặc định, firmware hiện tại
  chưa hỗ trợ), `monitor` (ghi nhận + cảnh báo), `enforce` (không subscribe/không trả lời
  đúng trong hạn → ngắt phiên). Bật theo từng client: `"clients": ["dev_moi_1"]` hoặc `["*"]`.
- Code tham chiếu cho client: `computeResponse()` trong `mqttBroker/registry/identityChallenge.js`.

## 5. Khi xác nhận danh tính bị lộ

Vòng đời (`mqtt_identity_state.json`):

```
active ──cách ly──► quarantined ──bỏ cách ly (báo nhầm)──► active
active | quarantined ──xác nhận bị lộ──► compromised
compromised ──duyệt khôi phục (đã xác minh thiết bị thật)──► recovering ──đăng ký danh tính mới──► active
recovering ──hết hạn ttl──► compromised
```

**Cách ly** (`quarantine`): ngắt mọi phiên, từ chối kết nối, gia hạn cert, phiếu khôi
phục cert và đăng ký cert khác. Key chưa bị thu hồi — dùng khi đang điều tra.

**Xác nhận bị lộ** (`compromise`, phải gõ lại clientId), theo thứ tự:
1. Ghi trạng thái `compromised` trước (dù bước sau lỗi, kết nối mới vẫn bị chặn).
2. Registry thu hồi: fingerprint hiện tại **và** cert trong thời gian chuyển tiếp vào
   `mqtt_revoked.json`; xóa HMAC key, mật khẩu MQTT legacy, entry clientId (giữ ACL để
   danh tính mới dùng lại topic).
3. Ngắt mọi phiên liên quan.
4. web_manager thu hồi ở PKI (serial) và cập nhật CSDL provisioning (reconciler tự thử lại nếu lỗi).

Sau đó: không đăng ký lại được (`identity_compromised`), fingerprint cũ không bao giờ
đăng ký lại được (`certificate_revoked` / `certificate_compromised`), không gia hạn/khôi phục cert.

## 6. Quy trình khôi phục có kiểm soát

1. Quản trị viên **xác minh thiết bị thật ngoài hệ thống**: cầm thiết bị, đối chiếu
   serial/MAC, chủ sở hữu xác nhận, hoặc nạp lại firmware tại xưởng.
2. "Duyệt khôi phục": ghi cách xác minh + mã tham chiếu + người duyệt; mở cửa sổ
   `ttlHours` (mặc định 72 h) cho **một** lần cấp danh tính mới.
3. "Cấp lại danh tính": trang "Chứng chỉ device" (điền sẵn clientId/topic) tạo
   **private key + certificate + HMAC key mới**, ghi trực tiếp vào thiết bị qua hotspot
   (phải ở cạnh thiết bị), đặt mật khẩu MQTT mới. Hoặc gọi API
   `POST /api/mqtt-clients/:clientId/reissue` (ESP), `POST /api/mqtt-clients/register` (service, CSR).
4. Đăng ký thành công → `active`, thế hệ danh tính +1, cảnh báo được đóng. Bản sao giữ
   key cũ không bao giờ kết nối lại được.

## 7. API

Registry (broker host, scope `broker:identity`):

| Method | Path | Body |
|---|---|---|
| GET | `/v1/identity/overview` | |
| GET | `/v1/identity/alerts?status=open\|acknowledged\|resolved\|all&clientId=` | |
| POST | `/v1/identity/alerts/:alertId/ack` | `{by, note?}` |
| GET | `/v1/clients/:clientId/identity` | |
| POST | `/v1/clients/:clientId/quarantine` | `{by, reason?}` |
| POST | `/v1/clients/:clientId/release` | `{by, note?}` |
| POST | `/v1/clients/:clientId/compromise` | `{by, reason?}` |
| POST | `/v1/clients/:clientId/recovery` | `{by, method, reference?, note?, ttlHours?}` |

web_manager (`/api/mqtt-clients`, JWT + quyền quản trị `authorizeMqtt`):
`GET identity/overview`, `GET identity/alerts`, `POST identity/alerts/:alertId/ack`,
`GET :clientId/identity`, `POST :clientId/quarantine|release|compromise|recovery|reissue`.

Admin: menu **Quản lý mqtt → Danh tính thiết bị** (lịch sử kết nối, cảnh báo, cách ly,
thu hồi, duyệt khôi phục, cấp lại).

## 8. Không ghi bí mật vào log

- Log/lịch sử chỉ chứa: clientId, địa chỉ IP, fingerprint rút gọn (thông tin công khai),
  lý do, người thao tác.
- Không log: private key, HMAC key, mật khẩu, nonce-MAC, token handover. Test
  `challenge-response ...` kiểm tra không dòng log nào chứa HMAC key hoặc MAC.
- `mqtt_identity_state.json`, `identity-guard.json` không chứa bí mật; quyền file 0600.

## 9. Hướng tiếp theo (cần đổi firmware/phần cứng)

Để **phân biệt** thiết bị thật với bản sao, key phải không đọc ra được:

- Secure element (ATECC608A/B, SE050): private key sinh trong chip, ký bên trong, không xuất ra.
- ESP32: Flash Encryption + Secure Boot v2 (chống đọc/chép firmware), HMAC peripheral /
  Digital Signature peripheral với key trong eFuse (ESP32-S2/S3/C3).
- Gắn danh tính với ID phần cứng (MAC eFuse) trong CSR/cert và kiểm tra khi kết nối
  (chỉ là tín hiệu, MAC giả mạo được nếu không có secure boot).
- Firmware mới hỗ trợ `_identity/<clientId>/challenge` với bộ đếm lưu trong NVS → bật `monitor`, rồi `enforce`.
- Nhiều broker: chuyển lịch sử/phiên sống sang store dùng chung (Redis…) để phát hiện trùng giữa các node.

# Tự động gia hạn certificate MQTT và xoay private key

Tài liệu này mô tả cách mọi client MQTT (thiết bị ESP32/ESP8266, mqttClient,
web_manager, AI_server, contex_ai) tự gia hạn certificate mTLS của mình trước
khi hết hạn, cách broker chấp nhận đồng thời certificate cũ và mới trong thời
gian chuyển tiếp, và cách khôi phục một thiết bị đã hết hạn.

Phạm vi: chỉ **certificate + private key TLS** của client MQTT. Các khóa khác
không bị đụng tới:

| Bí mật | Dùng để | Nơi lưu (thiết bị) | Gia hạn ở đây? |
|---|---|---|---|
| Certificate + private key P-256 | Xác thực mTLS với broker | EEPROM `MTLS_CLIENT_CERT_ADDRESS`, `MTLS_PRIVATE_KEY_ADDRESS` | **Có** |
| CA | Xác thực broker | EEPROM `MTLS_CA_CERT_ADDRESS` | Không (thay qua /setup) |
| HMAC key | Ký từng message (`MESSAGE_AUTH_*`) | EEPROM | Không |
| Khóa Ascon | Mã hóa payload | EEPROM / handshake Ascon | Không |

## 1. Kiến trúc

```
 client (thiết bị / backend)                 mqttBroker                         PkiService
 ─────────────────────────────               ─────────────────────────          ──────────────
  cert hiện tại (mTLS) ──HTTPS:8884──▶  Renewal Gateway ──mTLS (pki:renew)──▶  POST /v1/certificates/renew
                                         │  (danh tính = CN của cert)          kiểm tra: do CA ký, đúng CN,
                                         │                                     chưa thu hồi, chưa hết hạn
                                         ▼                                     (hoặc trong cửa sổ recovery)
                                      Broker Registry                          ký cert mới (profile device/
                                      fingerprint mới = current                service/account)
                                      fingerprint cũ  = previous (grace)
                                         ▲
  kết nối MQTT bằng cert mới ──TLS:8883──┘  → retirePrevious: cert cũ bị loại ngay
```

- **PkiService** vẫn là nơi duy nhất giữ khóa CA. Thêm route
  `POST /v1/certificates/renew` (scope `pki:renew`, bắt buộc idempotency key).
- **Broker Registry** vẫn là nơi duy nhất ghi các file JSON của broker. Gateway
  chạy trong cùng tiến trình mqttBroker nên không cần thư mục dùng chung.
- **Mỗi module tự giữ thư mục chứng chỉ riêng** và chỉ nói chuyện với gateway
  qua HTTPS; không module nào đọc thư mục chứng chỉ của module khác. Có thể chạy
  mỗi module trên một server.

### Xác thực của Renewal Gateway

- mTLS bằng **chính certificate MQTT hiện tại** (cùng CA với cổng 8883).
  Danh tính lấy từ CN; client không thể xin cert cho client khác.
- Kiểm tra cert trình ra với registry (`evaluateClient`): fingerprint hiện tại,
  hoặc fingerprint cũ còn trong grace (chỉ để phát lại đúng request đã gửi).
- Cert đã thu hồi: bị từ chối ở cả broker (registry) lẫn PKI (409
  `certificate_revoked`). **Không bao giờ gia hạn cert đã thu hồi.**
- Xoay key cần proof-of-possession (PoP):
  - Backend gửi CSR (chữ ký CSR là PoP).
  - Thiết bị gửi gọn: `publicKey` (base64 của điểm P-256 65 byte) và `pop`
    (ECDSA-SHA256 DER bằng key mới) trên chuỗi
    `iot-cert-renew-v1|<clientId>|<requestId>|<hex sha256(publicKey)>`.
  - Gia hạn giữ key: không gửi gì thêm, TLS handshake đã chứng minh sở hữu key.

### API của gateway (HTTPS, mặc định cổng `BROKER_RENEWAL_PORT`)

| Endpoint | Body | Ý nghĩa |
|---|---|---|
| `GET /v1/self/renewal` | – | Lịch: `notAfter`, `renewAfter`, `renewNow`, `rotateKey`, `checkIntervalHours`, … |
| `POST /v1/self/renew` | `{requestId, csr}` hoặc `{requestId, publicKey, pop}` hoặc `{requestId}` | Cấp cert mới; trả `{certificate, fingerprint256, notAfter, graceUntil, renewAfter}` |
| `POST /v1/self/recover` | như trên | Chỉ khi `BROKER_RENEWAL_RECOVERY=true` và admin đã cấp ticket |
| `POST /v1/self/report` | `{state: staged\|switched\|failed, error?}` | Client báo trạng thái để admin thấy |

API quản trị (registry API, mTLS dịch vụ, scope `broker:renewal`):
`GET /v1/renewals?since=`, `POST /v1/clients/:id/renewal-request`,
`POST /v1/clients/:id/recovery-ticket`.

## 2. Luồng gia hạn

1. Client kiểm tra định kỳ (mặc định 12 giờ; gateway có thể đổi qua
   `checkIntervalHours`). Gateway trả `renewNow` khi đã vào khoảng
   `renewBeforeDays` trước `notAfter`, hoặc khi admin yêu cầu gia hạn.
   Nếu gateway không liên lạc được, client dùng lịch cục bộ
   (`MQTT_RENEWAL_BEFORE_DAYS` / `CERT_RENEW_BEFORE_DAYS`).
2. Client tạo `requestId` (và key mới nếu xoay key), **ghi xuống bộ nhớ bền
   trước khi gửi**.
3. Gateway gọi PKI với idempotency key `gw:<clientId>:<requestId>`. Gửi lại
   cùng request (sau mất mạng, mất điện) nhận lại **đúng** certificate đó.
4. Gateway đăng ký fingerprint mới vào registry, giữ fingerprint cũ ở trạng
   thái grace (`graceDays`, tối đa 30), rồi mới trả cert cho client.
5. Client lưu cert, kết nối lại MQTT bằng cert mới.
6. Ngay khi broker thấy cert mới kết nối thành công, fingerprint cũ bị loại
   (`retirePrevious`). Nếu client không bao giờ chuyển, fingerprint cũ hết hiệu
   lực khi hết grace (`expireGracePeriods`). web_manager chỉ thu hồi cert cũ ở
   PKI sau khi broker đã loại nó.

### Chống mất key khi mất điện

**Backend Node/Python** (`packages/mqtt-cert-renewer`, `AI_server/mqtt_cert_renewer.py`):

- File `pending` (requestId, key mới, CSR) được ghi + fsync trước khi gửi.
- Ghi cert/key mới ra `.new`, sao lưu bản hiện tại thành `.prev`, rồi rename.
- Mỗi lần khởi động, `load()` thử các cặp (current, new, new-cert + current-key,
  new-cert + pending-key, current-cert + new-key, prev), chọn cặp **khớp nhau**
  có `notAfter` muộn nhất, rồi sửa lại file. Không có cách nào mất cả key cũ
  lẫn key mới.

**Firmware** (`CertRenewal.cpp`): bản ghi staging (~1,1 KB) trong NVS (ESP32,
ESP8266 RTOS: ghi nguyên tử) hoặc LittleFS (ESP8266 NON-OS: ghi file tạm rồi
rename). Các bước:

| Trạng thái | Đã lưu | Sau khi reset |
|---|---|---|
| `KEY_READY` | requestId, key mới | Gửi lại đúng request |
| `CERT_READY` | + cert mới đã kiểm tra | Thử kết nối bằng cặp mới |
| `VERIFIED` | broker đã chấp nhận | Chép vào EEPROM (một lần commit), đọc lại, xóa staging |

Key cũ trong EEPROM chỉ bị ghi đè sau khi broker đã chấp nhận cặp mới. Nếu cặp
mới bị broker từ chối `CERT_RENEW_TRIAL_FAILURES` lần (CONNACK 4/5, không tính
lỗi mạng), thiết bị quay về cặp cũ (vẫn hợp lệ trong grace) và báo lỗi.

Cert nhận về được kiểm tra trước khi lưu: là PEM, ≤ 767 byte (vừa vùng EEPROM),
`notAfter` ở tương lai, điểm public key trùng với key mới (hoặc key hiện tại).

## 3. Cấu hình

### Thời hạn certificate (PkiService)

`PKI_PROFILES` (đường dẫn file hoặc JSON inline). Mặc định giữ nguyên hành vi cũ:

```json
{
  "device":  { "defaultDays": 3650, "maxDays": 3650 },
  "service": { "defaultDays": 90,   "maxDays": 397 },
  "account": { "defaultDays": 365,  "maxDays": 397 }
}
```

Ví dụ chuyển thiết bị sang 1 năm: `PKI_PROFILES='{"device":{"defaultDays":365}}'`.
`PKI_MAX_RECOVERY_DAYS` (mặc định 180): cert hết hạn lâu hơn mức này không được
khôi phục, phải cấp lại từ đầu.

`policy.example.json` của PKI cần thêm `"mqtt_broker": ["pki:renew", "pki:read"]`.

### Thời điểm gia hạn (mqttBroker)

`mqtt_renewal_policy.json` cạnh các file broker (đọc lại khi file đổi; file lỗi
thì giữ bản hợp lệ gần nhất):

```json
{
  "defaults": { "renewBeforeDays": 30, "graceDays": 7, "rotateKey": true, "allowSameKey": true,
                "checkIntervalHours": 12, "validityDays": null, "recoveryTicketHours": 72 },
  "kinds":   { "device": { "graceDays": 14 }, "service": { "graceDays": 1 } },
  "clients": { "web_manager": { "kind": "service" }, "dev1": { "renewBeforeDays": 45 } }
}
```

Biến môi trường gateway:

| Biến | Ý nghĩa |
|---|---|
| `BROKER_RENEWAL_PORT` | Bật gateway (vd 8884). Không đặt: tắt, broker vẫn chạy bình thường |
| `BROKER_PKI_URL` | URL PkiService |
| `BROKER_SERVICE_TLS_CA/_CERT/_KEY` | Cert dịch vụ `mqtt_broker` để gọi PKI (service mesh) |
| `BROKER_RENEWAL_TLS_CERT/_KEY` | Cert server của gateway (mặc định `certs/server.*`) |
| `BROKER_RENEWAL_CA` | CA dùng xác thực client (mặc định `certs/ca.crt`) |
| `BROKER_RENEWAL_RECOVERY` | `true` để mở `/v1/self/recover` |

### Client backend

| Biến | Mặc định |
|---|---|
| `MQTT_RENEWAL_URL` (hoặc `<PREFIX>RENEWAL_URL`, vd `MQTT_CONTEXT_RENEWAL_URL`) | không đặt = tắt |
| `MQTT_RENEWAL_BEFORE_DAYS` | 30 (dự phòng khi gateway không trả lời) |
| `MQTT_RENEWAL_CHECK_HOURS` | 12 |
| `MQTT_RENEWAL_ROTATE_KEY` | theo chính sách gateway |
| `MQTT_RENEWAL_RECOVERY` | `false` |
| `MQTT_RENEWAL_SERVER_CA`, `MQTT_RENEWAL_SERVERNAME` | CA của broker / tên TLS |
| `MQTT_CLIENT_KEY_PASSPHRASE` | mã hóa private key trên đĩa (nếu có) |

Retry khi lỗi: backoff mũ có jitter, từ 5 phút đến 6 giờ.

### Firmware

- `config_features.h`: `ENABLE_CERT_RENEWAL` (cần `ENABLE_MTLS`, có kiểm tra
  trong `config_checks.h`).
- `timing.h`: `CERT_RENEW_*` (cổng gateway, số ngày, chu kỳ, retry, xoay key,
  recovery, số lần thử, giới hạn phản hồi).
- Settings MQTT (JSON qua /setup) nhận thêm trường tùy chọn `renew_port`.

## 4. Admin

Menu MQTT → **Hạn chứng chỉ** (`MqttCertificateStatus.js`): hạn dùng, số ngày
còn lại, trạng thái gia hạn (đã cấp / đã chuyển / lỗi / hết hạn), lỗi gần nhất,
banner cảnh báo, tự làm mới mỗi 60 giây. Nút:

- **Gia hạn**: đặt cờ yêu cầu; client gia hạn ở lần kiểm tra kế tiếp.
- **Đổi key**: như trên nhưng bắt buộc xoay private key.
- **Khôi phục**: cấp recovery ticket cho thiết bị đã hết hạn.

web_manager đồng bộ dữ liệu từ `GET /v1/renewals` trong reconciler; các lần tự
gia hạn được ghi thành bản ghi ACTIVE với `created_by = self:<clientId>`.

## 5. Khôi phục thiết bị đã hết hạn

1. Bật `BROKER_RENEWAL_RECOVERY=true` trên broker.
2. Admin bấm **Khôi phục** → ticket gắn đúng fingerprint đang đăng ký, có TTL
   (`recoveryTicketHours`), dùng một lần.
3. Thiết bị (với `CERT_RENEW_ALLOW_RECOVERY`) hoặc backend (`MQTT_RENEWAL_RECOVERY=true`)
   gọi `/v1/self/recover` bằng cert hết hạn.
4. Gateway chỉ bỏ qua đúng lỗi `CERT_HAS_EXPIRED`, vẫn kiểm tra chữ ký chuỗi CA,
   bắt buộc P-256. PKI kiểm tra thêm: do CA này ký, đúng CN, chưa thu hồi, hết
   hạn chưa quá `PKI_MAX_RECOVERY_DAYS`. Grace = 0 (cert cũ không còn dùng được).
5. Không có ticket, cert bị thu hồi hoặc hết hạn quá lâu: cấp lại qua /setup
   như thiết bị mới.

Phía client **không bao giờ** tắt xác thực TLS của broker.

## 6. Tương thích

- Cert cũ 3650 ngày vẫn dùng được; khi gia hạn, PKI chấp nhận cert legacy nếu do
  chính CA đó ký.
- Entry registry cũ chỉ có `subjectCN` được chuyển sang fingerprint, fingerprint
  legacy được giữ trong grace.
- Thiết bị cũ không có `ENABLE_CERT_RENEWAL` vẫn kết nối bình thường; admin vẫn
  thấy hạn dùng từ lần kết nối gần nhất.

## 7. Lưu ý giới hạn

- **ESP8266 RAM**: chỉ một phiên TLS tại một thời điểm, nên mỗi lần kiểm tra
  (12 giờ/lần) thiết bị đóng MQTT, gọi gateway rồi kết nối lại.
- **Bộ đệm RX ESP8266 (2048 B)**: Node không hỗ trợ MFLN, nên phản hồi của
  gateway phải nhỏ; giới hạn `CERT_RENEW_RESPONSE_MAX` = 1800 B. Profile device
  có `espLimits` để cert ≤ 767 B.
- **ESP8266 NON-OS** cần phân vùng FS (LittleFS) cho bản ghi staging; không có
  FS thì tính năng tự tắt và ghi log lỗi.
- EEPROM commit trên ESP8266 NON-OS không nguyên tử: bản ghi `VERIFIED` được giữ
  đến khi đọc lại EEPROM khớp, nên reset giữa chừng chỉ dẫn đến việc chép lại.
- Nếu thiết bị mất bản ghi staging sau khi gateway đã cấp cert (ví dụ xóa flash),
  cert cũ vẫn hợp lệ trong grace nhưng không xin lại được (`already_renewed`);
  sau grace cần quy trình khôi phục.

## 8. File liên quan

- PkiService: `src/profiles.js`, `src/pki.js` (`renew`, `checkPresented`), `src/api.js`
- Broker: `registry/renewalGateway.js`, `renewalPolicy.js`, `renewalStore.js`, `registry.js`, `api.js`, `MqttBroker1885.js`
- Thư viện: `packages/mqtt-credentials` (PoP), `packages/mqtt-cert-renewer`
- Backend: `mqttClient/app/config/certRenewal.js`, `web_manager/server/services/mqtt/mqttService.js`,
  `web_manager/server/services/mqttProvisioning/*`, `contex_ai/backend/src/mqtt/client.js`, `AI_server/mqtt_cert_renewer.py`
- Admin: `admin/src/container/manager/mqtt/MqttCertificateStatus.js`
- Firmware: `CertDer.h`, `CertRenewal.cpp`, `MqttTransport.cpp`, `MqttPlatform.h`, `NetworkMqtt.*`, `TaskNetwork.cpp`, `SetupPortal.cpp`

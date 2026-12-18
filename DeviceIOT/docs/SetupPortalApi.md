# DeviceIOT – API cấu hình `/setup` và `/wifi` (tài liệu cho Web)

Nguồn: `SetupPortal.cpp`, `eeprom_layout.h`, `timing.h`, `config_features.h`.

Khi thiết bị ở chế độ **ApPortal** (WifiMode = 4), nó phát Access Point và mở web server cấu hình. Web (trang config) gọi lần lượt:

1. `POST /setup` – nạp cấu hình MQTT + chứng chỉ mTLS → thiết bị restart, vẫn ở ApPortal.
   **Chỉ chạy ở 2 chế độ:** thiết bị mới (chưa cài gì, AP `setup_now`) và ApPortal sau khi giữ nút
   cấu hình mạng ≥ 10 s (AP `ESP_Config`); cả hai đều là hotspot thuần (`WIFI_AP`). Ở mọi chế độ khác
   (Station chưa có SSID, AP dự phòng khi Station/OTA mất mạng…) route `/setup` không tồn tại (404); handler còn trả
   `403 {"success":false,"error":"setup_requires_hotspot_mode"}` nếu không ở `WIFI_AP`.
2. `POST /wifi` – nạp SSID/password → thiết bị restart sang chế độ Station và trả về danh tính MQTT để web đăng ký vào tài khoản người dùng.

> Thiết bị lưu cấu hình vào **EEPROM** (byte offset), không phải thanh ghi Modbus. "Địa chỉ" bên dưới là offset EEPROM; web không đọc/ghi trực tiếp, chỉ cần dùng để kiểm tra giới hạn kích thước.

## 1. `GET /`

Kiểm tra thiết bị đang ở chế độ cấu hình.

```json
{"data":true,"device":"DeviceIOT","mode":"configuration"}
```

## 2. `POST /setup`

- Body gửi ở form field `data` **hoặc** raw body (`plain`). JSON object, tối đa **4096 byte** (`SETUP_REQUEST_MAX_LENGTH`).

### 2.1 Trường request

| Trường | Bắt buộc | Kiểu | Max (ký tự) | Ghi chú |
|---|---|---|---|---|
| `mqtt_host` | nên có | string | – | Gộp vào JSON MQTT |
| `mqtt_port` | nên có | number/string | – | Gộp vào JSON MQTT |
| `mqtt_client` | nên có | string | – | clientId, cũng là `mqtt_id` ở reply `/wifi` |
| `mqtt_user` | nên có | string | – | Gộp vào JSON MQTT |
| `mqtt_pwd` | nên có | string | – | Trả lại ở `/wifi` là `mqtt_pass` |
| `public_topic` | nên có | string | – | Topic thiết bị publish (`mqtt_pub`) |
| `subcribe_topic` | nên có | string | – | Topic thiết bị subscribe (`mqtt_sub`). *Giữ đúng chính tả `subcribe`* |
| `mqtt_ca_cert` | **Có** | PEM string | 703 | CA cert |
| `mqtt_client_cert` | **Có** (`ENABLE_MTLS=1`) | PEM string | 767 | Cert thiết bị |
| `mqtt_private_key` | **Có** (`ENABLE_MTLS=1`) | PEM string | 255 | Khóa SEC1 ECDSA P-256 (~134 B). PKCS#8 (246 B) cũng vừa nhưng sát giới hạn |
| `mqtt_auth_key_id` | Chỉ khi `ENABLE_MESSAGE_AUTHENTICATION=1` (hiện **tắt**) | string | 32 | Tên key trong `mqtt_message_auth.json`, thường là clientId |
| `mqtt_auth_secret` | như trên | string | 64 | Ví dụ 32 byte dạng hex |

- Bảy trường `mqtt_*` / topic ở trên được gộp thành **một JSON** lưu vào EEPROM, tổng độ dài JSON đã serialize phải **≤ 447 ký tự**. Trường khác trong body (config.html gửi thừa) bị bỏ qua.
- Chỉ dùng ECDSA P-256. **Chứng chỉ RSA không vừa bộ nhớ.** Nếu file có CRLF, mỗi cert dài thêm ~11 byte; nên chuẩn hóa về LF để chắc vừa.
- Thiết bị kiểm tra cấu trúc PEM (`pem::isCertificate`, `pem::isPrivateKey`) và độ dài.

### 2.2 Bản đồ EEPROM do `/setup` ghi

| Vùng | Offset | Kích thước vùng (gồm `\0`) | Độ dài chuỗi tối đa |
|---|---|---|---|
| MQTT_SETTINGS (JSON gộp) | 227 | 448 | 447 |
| MTLS_CA_CERT | 675 | 704 | 703 |
| MTLS_CLIENT_CERT | 1379 | 768 | 767 |
| MTLS_PRIVATE_KEY | 2147 | 256 | 255 |
| MESSAGE_AUTH_KEY_ID *(tắt)* | 2403 | 33 | 32 |
| MESSAGE_AUTH_SECRET *(tắt)* | 2436 | 65 | 64 |
| WIFI_MODE | 1 | 1 | ghi giá trị `4` (ApPortal) |

Ghi theo kiểu nguyên tử (`writeStrings`): lỗi thì không ghi dở.

### 2.3 Response

Thành công (HTTP 200), sau đó thiết bị restart:

```json
{"success":true,"saved":true,"restart":true}
```

Lỗi: `{"success":false,"error":"<mã>"}`

| HTTP | `error` | Nguyên nhân |
|---|---|---|
| 400 | `invalid_setup_payload_size` | Body rỗng hoặc > 4096 B |
| 400 | `invalid_setup_json` | Không phải JSON object |
| 400 | `missing_mtls_credentials` | Thiếu `mqtt_ca_cert` / `mqtt_client_cert` / `mqtt_private_key` (hoặc không phải string) |
| 400 | `invalid_or_oversized_mtls_credentials` | PEM sai định dạng hoặc vượt kích thước |
| 400 | `mqtt_configuration_too_large` | JSON MQTT gộp > 447 ký tự |
| 400 | `invalid_message_auth_credentials` | Chỉ khi bật message-auth: thiếu/rỗng/quá dài |
| 500 | `configuration_storage_failed` | Ghi EEPROM lỗi |

## 3. `POST /wifi` (mọi method đều được chấp nhận)

Body (`data` hoặc raw), JSON, tối đa 4096 B:

| Trường | Bắt buộc | Max | EEPROM offset / vùng |
|---|---|---|---|
| `ssid` | Có, không rỗng | 32 | 2 / 33 B |
| `password` | Không (có thể rỗng) | 63 | 35 / 64 B |

Sau khi lưu, thiết bị ghi WIFI_MODE = `1` (Station) và restart.

Response thành công (HTTP 200):

```json
{
  "saved": true,
  "restart": true,
  "success": true,
  "registered": true,
  "mqtt_id": "<mqtt_client>",
  "mqtt_pub": "<public_topic>",
  "mqtt_sub": "<subcribe_topic>",
  "mqtt_pass": "<mqtt_pwd>"
}
```

- `registered=false` (và không có 4 trường `mqtt_*`) nếu chưa có cấu hình MQTT hợp lệ trong EEPROM, nghĩa là chưa gọi `/setup` hoặc dữ liệu hỏng.
- Web dùng 4 trường này để đăng ký thiết bị vào tài khoản (`web_manager registerDeviceMqtt`).

Lỗi: `400 {"success":false,"error":"invalid JSON"}` hoặc `"invalid Wi-Fi credentials"`; `500 "credential_storage_failed"`.

## 4. Giá trị WifiMode (EEPROM offset 1)

| Giá trị | Mode |
|---|---|
| 1 | Station – nối Wi-Fi, chạy MQTT/LAN |
| 2 | BleProvision |
| 3 | SmartConfig |
| 4 | ApPortal – `/setup`, `/wifi` |
| 5 | Ota |

## 5. Bản đồ EEPROM đầy đủ (tham khảo)

Các vùng không do `/setup` ghi được cấu hình qua command MQTT/HTTP khác. Số nhiều byte là little-endian.

| Vùng | Offset | Kích thước |
|---|---|---|
| (unused) | 0 | 1 |
| WIFI_MODE | 1 | 1 |
| WIFI_SSID | 2 | 33 |
| WIFI_PASS | 35 | 64 |
| FW_VERSION | 99 | 16 |
| Legacy schedule (không đọc) | 115 | 112 |
| MQTT_SETTINGS | 227 | 448 |
| MTLS_CA_CERT | 675 | 704 |
| MTLS_CLIENT_CERT | 1379 | 768 |
| MTLS_PRIVATE_KEY | 2147 | 256 |
| MESSAGE_AUTH_KEY_ID | 2403 | 33 |
| MESSAGE_AUTH_SECRET | 2436 | 65 |
| ASCON_PUBLIC_KEYS (10 × (32 hex + `\0`)) | 2501 | 330 |
| SCHEDULE (header 4 B `'S' 'C' ver 20`; 20 × 6 B record; 20 × 5 B meta) | 2831 | 224 |
| ON_TIMER (uint32 giây, 1..86400; 0 = tắt) | 3055 | 4 |
| COUNTDOWN (uint32 giây) | 3059 | 4 |
| THRESHOLD (2 × uint32) | 3063 | 8 |

`EEPROM_SIZE` = 3071 B (ngân sách tối đa 3072).

## 6. Ví dụ gọi từ web

```js
// 1) Nạp cấu hình MQTT + mTLS (đang kết nối vào AP của thiết bị)
const setup = {
  mqtt_host, mqtt_port, mqtt_client, mqtt_user, mqtt_pwd,
  public_topic, subcribe_topic,
  mqtt_ca_cert, mqtt_client_cert, mqtt_private_key,
};
const body = JSON.stringify(setup);
if (new TextEncoder().encode(body).length > 4096) throw new Error('setup > 4096 B');

let r = await fetch(`http://${deviceIp}/setup`, { method: 'POST', body });
let j = await r.json();            // { success, saved, restart } hoặc { success:false, error }
if (!j.success) throw new Error(j.error);

// 2) Chờ thiết bị restart xong (AP phát lại), rồi gửi Wi-Fi
r = await fetch(`http://${deviceIp}/wifi`, {
  method: 'POST',
  body: JSON.stringify({ ssid, password }),
});
j = await r.json();
if (j.registered) {
  await registerDeviceMqtt({ id: j.mqtt_id, pub: j.mqtt_pub, sub: j.mqtt_sub, pass: j.mqtt_pass });
}
```

## 7. Checklist validate phía web trước khi gửi

- `mqtt_ca_cert` ≤ 703, `mqtt_client_cert` ≤ 767, `mqtt_private_key` ≤ 255 ký tự (đếm cả `\n`).
- JSON của 7 trường MQTT ≤ 447 ký tự.
- Toàn bộ body ≤ 4096 byte.
- Cert/khóa là PEM ECDSA P-256, chuẩn hóa xuống dòng về `\n`.
- `ssid` 1..32, `password` ≤ 63 ký tự.
- Dùng đúng tên trường `subcribe_topic` (không phải `subscribe_topic`).
- Sau mỗi `/setup` và `/wifi` thiết bị restart, cần chờ trước khi gọi bước tiếp theo.

# Điều hòa qua IR (com 16)

Một thiết bị DeviceIOT ESP32 gắn LED hồng ngoại làm **bộ phát IR** cho một
hoặc nhiều điều hòa trong cùng phòng. `contex_ai` gửi lệnh qua MQTT, thiết bị
phát nguyên trạng thái điều hòa (nguồn, chế độ, nhiệt độ, quạt) bằng lớp
`IRac` của thư viện IRremoteESP8266.

## Bật tính năng

1. Phần cứng: LED IR 940 nm qua transistor NPN (ví dụ 2N2222, điện trở nền
   1 kΩ, điện trở LED ~33 Ω từ 5 V) nối vào `IR_AC_SEND_PIN`
   (`board_pins.h`: GPIO4 trên bo dust ESP32-WROOM, GPIO1 trên ESP32-C3).
2. Cài thư viện **IRremoteESP8266 ≥ 2.8.6** (Arduino Library Manager).
3. Đặt `SUPPORT_IR_AC 1` trong `config_features.h` rồi build lại.

Khi `SUPPORT_IR_AC 0` (mặc định), `IrAcCommand.cpp` không được biên dịch và
`com 16` trả `{"rc":16,"rs":2}` như mọi lệnh không hỗ trợ.

ESP8266 (`DeviceIOT8266`) không có lệnh này.

## Lệnh

```json
{"com":16,"pr":"DAIKIN","md":1,"pw":1,"mo":2,"tp":26,"fn":0,"cid":123,"pa":"<mật khẩu thiết bị>"}
```

| Trường | Ý nghĩa |
|---|---|
| `pr` | Tên giao thức theo IRremoteESP8266 (`DAIKIN`, `MITSUBISHI_AC`, `PANASONIC_AC`, `LG`, `SAMSUNG_AC`, `GREE`, `TOSHIBA_AC`…). Bắt buộc. |
| `md` | Model của giao thức đó (tùy chọn, > 0). |
| `pw` | 0 tắt, 1 bật. |
| `mo` | 1 auto, 2 cool, 3 heat, 4 dry, 5 fan (bỏ qua khi `pw` = 0). |
| `tp` | 16–30 °C (bỏ qua khi `pw` = 0). |
| `fn` | 0 auto, 1 min, 2 low, 3 medium, 4 high, 5 max. |
| `cid` | Mã lệnh do server chọn, thiết bị gửi lại để ghép phản hồi. |

## Trả lời

```json
{"rc":16,"rs":0,"cid":123}
```

`rs` 0 = đã phát khung IR; 2 = trường sai hoặc giao thức không hỗ trợ;
5 = phát thất bại; 6 = sai mật khẩu `pa`.

**IR là một chiều.** `rs` 0 chỉ chứng minh ESP32 đã phát, không chứng minh
điều hòa nhận được. Vì vậy `contex_ai` kết thúc lệnh ở `SENT_UNVERIFIED` /
đề xuất ở `COMPLETED_UNVERIFIED`, không bao giờ `COMPLETED`.

## Phía contex_ai

Khai báo điều hòa (`POST /api/admin/ac-devices`):

```json
{"device_id":"ac_office_b","zone_id":"office_b","integration_type":"ir",
 "ir_protocol":"DAIKIN","bridge_client_id":"<clientId của ESP32 IR>",
 "command_password":"<mqtt_pwd của ESP32 IR>","default_mode":"cool","default_fan":"auto"}
```

- Lệnh đi tới `sub_c/{bridge_client_id}` (hoặc `command_topic` nếu khai báo).
- Phản hồi đọc từ `pub_c/{bridge_client_id}`.
- Không có phản hồi sau `AC_COMMAND_TIMEOUT_SEC` (60 s): gửi lại tối đa
  `AC_COMMAND_RETRIES` lần (mặc định 1) với `cid`/`nonce` mới, sau đó `FAILED`
  và báo admin.
- ACL broker: `climate_backend` cần quyền publish `sub_c/{bridge_client_id}` và
  subscribe `pub_c/{bridge_client_id}`.

## Chưa kiểm chứng

Mã firmware chưa được biên dịch trong môi trường phát triển hiện tại (không có
toolchain ESP32) và chưa thử trên điều hòa thật. Cần: build với
`SUPPORT_IR_AC 1`, kiểm tra từng hãng điều hòa đang dùng (giao thức + model),
đo tầm phát của LED.

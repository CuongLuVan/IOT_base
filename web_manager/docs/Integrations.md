# Thiết kế adapter cho hệ sinh thái khác

Đã triển khai: Home Assistant (`docs/HomeAssistant.md`). Các hệ sinh thái khác dưới
đây **mới là thiết kế, chưa có mã**.

## Hợp đồng adapter (`server/services/integrations/index.js`)

```js
{
  name: 'home_assistant',
  topics: ['iot/ha/+/set/+'],              // filter MQTT adapter cần nghe
  refresh(): Promise,                       // 60 s: đọc lại danh sách thiết bị được công khai
  onMessage(topic, payload): Promise,       // mọi bản tin web_manager nhận
  tick(): Promise,                          // kiểm tra định kỳ (offline...)
}
```

Adapter được tạo bằng các hàm tiêm vào (`listDevices`, `publish`, `subscribe`,
`sendCommand`, `requestStatus`), nên:

- không bao giờ thấy `pa` hay định dạng firmware;
- lệnh luôn đi qua `deviceStatus.publishCommand`, nơi kiểm tra ACL của web_manager
  và thêm `pa`;
- quyền theo `device_access`: `view` thì chỉ đọc, `control` trở lên mới điều khiển được.

Mô hình thiết bị chung (đã có trong `homeAssistant.js`):

| khái niệm | nguồn |
|---|---|
| switch kênh n | bit n-1 của `co.port`; lệnh `{"com":1,"value","mask"}` |
| cảm biến | `decodeFirmwareStatus` (nhiệt độ, độ ẩm, PM, khoảng cách, lượt) |
| điện năng | `pw` (docs/Energy.md) |
| online | có trạng thái trong 3 phút |

## Google Home / Alexa (cloud-to-cloud)

Cả hai cần một endpoint HTTPS công khai cùng tài khoản OAuth 2.0 liên kết với người dùng
web_manager, và phải được Google hoặc Amazon duyệt.

- Google: Smart Home Actions, gồm intent SYNC/QUERY/EXECUTE/DISCONNECT. Switch dùng
  trait `OnOff`, cảm biến dùng `TemperatureSetting` (chỉ đọc) và `SensorState` (PM2.5).
- Alexa: Smart Home Skill (Lambda hoặc HTTPS). Interface `PowerController`,
  `TemperatureSensor`, cùng `ChangeReport` để báo khi trạng thái đổi.
- Tái sử dụng adapter: `listDevices` = `access.listAccessible(account)` của người
  dùng đã liên kết, EXECUTE → `deviceCommand`, QUERY → trạng thái cuối cùng
  (`deviceStatusService.getStatus`).
- Cần thêm: bảng `oauth_links` (token hash, account_key, hệ sinh thái), endpoint
  `/oauth/authorize|token`, thu hồi liên kết khi thu hồi chia sẻ.

## Apple Home / Matter

- Nhanh nhất là chạy Matterbridge hoặc Homebridge trên LAN, đọc thiết bị từ Home
  Assistant (đã có) hoặc qua plugin MQTT với topic `iot/ha/...`. Cách này không cần thêm mã server.
- Matter gốc trên ESP32 (esp-matter) phải viết lại firmware, cần chứng nhận CSA và
  không tương thích ESP8266, nên không khuyến nghị cho dòng thiết bị hiện tại.

## Node-RED / hệ thống khác

Dùng topic `iot/ha/...` (đã ổn định, có ACL riêng) hoặc tài khoản MQTTS của người dùng
(`/api/device-access/mqtt-credentials`, topic `pub_c/<id>`/`sub_c/<id>`). Phải tự thêm
`timestamp`/`nonce`, và với `sub_c` phải có `pa`.

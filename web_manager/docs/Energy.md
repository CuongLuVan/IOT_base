# Điện năng (đo điện, kWh, chi phí, cảnh báo)

Trạng thái: **chỉ có phía server**. Chưa có phần cứng đo điện và firmware chưa
gửi dữ liệu này. Toàn bộ kiểm thử dùng số liệu giả lập; chức năng chỉ được coi
là hoàn thành khi một thiết bị đo thật gửi dữ liệu và kết quả khớp công tơ.

## Payload thiết bị cần gửi

Thêm khóa `pw` vào bản tin trạng thái trên `pub_c/<clientId>` (cùng bản tin
`se/va/co`, hoặc bản tin riêng), mỗi 10–60 s:

```json
{"se":1,"va":"...","co":"...","pw":{"v":230.1,"a":1.23,"w":280.5,"pf":0.98,"hz":50.0,"kwh":12.345}}
```

| khóa | đơn vị | giới hạn chấp nhận |
|---|---|---|
| v | V | 0–500 |
| a | A | 0–200 |
| w | W, công suất tác dụng | 0–100000 (thiếu thì tính `v·a·pf`) |
| pf | | 0–1 |
| hz | Hz | 40–70 |
| kwh | kWh, bộ đếm của chip | tùy chọn |

Giá trị ngoài giới hạn bị bỏ, không làm hỏng cả bản ghi. Gợi ý phần cứng: PZEM-004T v3
(Modbus UART, có bộ đếm kWh), HLW8032/BL0937 (cần hiệu chuẩn).

## Cách tính

- Có `kwh`: lấy hiệu hai lần đọc. Bộ đếm giảm (reset/thay chip) hoặc tăng phi lý → 0 cho lần đó.
- Không có `kwh`: tích phân hình thang công suất. Khoảng mất dữ liệu > 5 phút không được tính.
- Lưu tối đa 1 bản ghi / 10 s / thiết bị, giữ 400 ngày.
- Chi phí theo biểu giá của thiết bị (`energy_settings.tariff`):
  - `tiered`: bậc thang theo kWh **lũy kế trong tháng** (giờ Asia/Ho_Chi_Minh).
  - `flat`: một giá.
  - `tou`: theo khung giờ.
  - Có VAT %.
- Biểu giá mặc định là bậc thang 6 bậc với **đơn giá mẫu**. Người quản lý phải
  nhập giá hiện hành, vì giá điện thay đổi theo quyết định nhà nước.

## Cảnh báo

- Các loại: `over_power`, `over_current`, `under_voltage`, `over_voltage`,
  `daily_limit` (theo ngưỡng cài đặt), và `spike`.
- `spike` = công suất > trung bình + 4σ của 60 bản ghi gần nhất, > 1,5× trung bình và > 100 W.
- Cùng loại cảnh báo không ghi lại trong 30 phút nếu chưa được xác nhận.
- Cảnh báo được lưu trong `energy_alerts` và hiển thị trên giao diện. Chưa có thông
  báo đẩy, vì cơ chế web-push hiện tại gửi cho mọi trình duyệt chứ không theo người dùng.

## API (`POST`, token admin/customer, quyền theo `device_access`)

| đường dẫn | quyền | body |
|---|---|---|
| /api/energy/latest | view | `{mqtt_microservice_id}` |
| /api/energy/summary | view | `{mqtt_microservice_id, from?, to?, group_by: day\|month}` (mặc định: từ đầu tháng) |
| /api/energy/alerts | view | `{mqtt_microservice_id, include_acknowledged?, limit?}` |
| /api/energy/alerts/ack | manager | `{mqtt_microservice_id, energy_alert_id}` |
| /api/energy/settings | manager | `{mqtt_microservice_id, max_power_w, max_current, min_voltage, max_voltage, daily_kwh_limit, tariff}` |

Ví dụ tariff:

```json
{"type":"tiered","vatPct":8,"tiers":[{"upTo":50,"price":1984},{"upTo":100,"price":2050},{"upTo":null,"price":3460}]}
```

## Mã

- `server/services/energy/energyCalc.js`: phân tích, kWh, phát hiện bất thường.
- `server/services/energy/tariff.js`: biểu giá.
- `server/services/energy/energyService.js`: lưu trữ, tổng hợp.
- `server/services/energy/index.js`: nghe MQTT.
- Test: `test/energy.test.js`.

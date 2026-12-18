# Relay nâng cao: interlock, trạng thái sau mất điện, hẹn giờ lặp

Mã: `RelayPolicyCore.h` (logic thuần, có test host), `RelayPolicy.cpp`
(lưu EEPROM, đồng bộ giữa các task), áp dụng trong `TaskDevice.cpp` ngay sau
`PortArbiter`. Giống nhau trên DeviceIOT và DeviceIOT8266.

## Thứ tự áp dụng mỗi chu kỳ TaskDevice (25 ms)

1. `PortArbiter` (lịch, lệnh trực tiếp, nút, ngưỡng, đếm ngược, tự tắt…).
2. **Hẹn giờ lặp**: chỉ tác động ở cạnh chuyển pha (bật / tắt). Điều khiển tay
   giữa hai cạnh được giữ tới cạnh kế tiếp, giống lịch.
3. **Interlock**: áp dụng cho kết quả cuối, nên không nguồn nào (kể cả nút bấm,
   ngưỡng, hẹn giờ lặp) bật được hai cổng cùng nhóm.

## Lệnh `com 17`: interlock và trạng thái khi cấp nguồn

```json
{"com":17}                                      // chỉ đọc
{"com":17,"il":[3],"dt":500}                    // cổng 1+2 loại trừ nhau, thời gian chết 500 ms
{"com":17,"il":[]}                              // bỏ interlock
{"com":17,"pm":2}                               // khôi phục trạng thái trước khi mất điện
{"com":17,"pm":1,"pk":1}                        // luôn bật cổng 1 khi có điện
{"com":17,"pm":0}                               // luôn tắt (mặc định, như trước)
```

Trả lời: `{"rc":17,"rs":0,"il":[3,0,0,0],"dt":500,"pm":2,"pk":0,"cy":[[mask,on,off,en],[...]]}`.

- `il`: tối đa 4 nhóm, mỗi nhóm là bitmask ≥ 2 cổng có thật, các nhóm không
  chồng nhau. Cổng bật **sau cùng** thắng; cổng kia tắt.
- `dt` (0–10000 ms): khi chuyển giữa hai cổng cùng nhóm, tắt cổng cũ ngay, bật
  cổng mới sau `dt` (động cơ đảo chiều, sao/tam giác). Một lệnh mới trong nhóm
  trước khi hết `dt` thay lệnh đang chờ.
- `pm` 2 (khôi phục): trạng thái cổng được lưu theo nhịp commit của
  `Automation` (`SETTINGS_FLUSH_INTERVAL_MS` = 15 s), nên mất điện trong vòng
  15 s sau lần đổi cuối có thể khôi phục trạng thái trước đó. Chỉ ở chế độ này
  việc bật/tắt relay mới ghi EEPROM.
  Chỉ lưu trạng thái do **người dùng** tạo ra: lệnh (MQTT/LAN/HTTP), nút bấm,
  lịch hẹn giờ (kể cả auto OFF của lịch) và countdown. Các lần đổi do **hẹn giờ
  lặp (cycle)**, **ngưỡng** hoặc **on-timer** không được lưu: chúng có thể đổi
  liên tục và làm mòn flash (mỗi commit ghi lại cả khối EEPROM ~3 KB trong NVS),
  và sau khi có điện lại chúng tự chạy lại (cycle bắt đầu bằng pha ON, ngưỡng
  đánh giá lại theo cảm biến).
- Trạng thái khi cấp nguồn luôn được lọc qua interlock.

## Lệnh `com 18`: hẹn giờ lặp

```json
{"com":18,"id":1,"po":1,"on":600,"of":1800,"en":1}   // cổng 1: bật 10 phút, tắt 30 phút, lặp mãi
{"com":18,"id":1,"en":0}                             // dừng
```

- 2 bộ (`id` 1, 2), `on`/`of` 1–86400 s; hai bộ đang bật không được dùng chung cổng.
- Lưu EEPROM; sau khởi động hoặc khi đổi cấu hình, chu kỳ bắt đầu lại từ pha BẬT.
- Chạy theo `millis()`, không cần đồng hồ thực hay mạng.

Trả lời giống `com 17`. Sai tham số → `rs` 2 (không đổi gì).

## EEPROM

Bản ghi 33 byte tại 115–147 (đầu vùng "legacy schedule" chưa bao giờ được đọc):
magic `RP`, phiên bản, CRC-8. Byte cũ trong vùng đó không bao giờ khớp magic +
CRC nên được đọc là mặc định (không interlock, tắt khi cấp nguồn, không hẹn giờ
lặp). Không tăng `EEPROM_SIZE`.

## Chưa kiểm chứng

Chưa biên dịch / chạy trên phần cứng trong môi trường phát triển hiện tại.
Logic thuần có test trong `tests/core_logic_test.cpp` (`testRelayPolicy`,
`make test`). Cần thử: chuyển relay thật với `dt`, mất điện ở chế độ `pm` 2.

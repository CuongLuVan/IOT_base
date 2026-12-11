# SPEC: SMART OFFICE CLIMATE ASSISTANT
## Hệ thống AI phân tích nhiệt độ, độ ẩm và điều phối điều hòa văn phòng

### 0. Ghi chú rà soát (CHỜ DUYỆT – xóa mục này sau khi duyệt)

Các mâu thuẫn/thiếu sót đã phát hiện và đã sửa trực tiếp trong tài liệu, đánh dấu **[SỬA]**:

| # | Vấn đề | Mục | Cách xử lý |
|---|---|---|---|
| 1 | "hơn 20 nhân viên" nhưng ví dụ Office A 25 + Office B 15 = 40 | §1 | Sửa thành khoảng 40 nhân viên, nhiều khu vực |
| 2 | Spec chọn Mosquitto/EMQX, repo đã có broker Aedes tự viết (TLS ECDSA, ACL theo clientId, HMAC, chống replay) | §2 | Dùng lại broker hiện có |
| 3 | Spec dùng PostgreSQL/MySQL, web_manager hiện dùng MySQL + knex | §2 | Chọn MySQL làm mặc định |
| 4 | Topic spec `office/.../telemetry` khác topic thực tế `pub_c/{clientId}`/`sub_c/{clientId}`; payload thực tế dùng `metrics.temperatureC`, `humidityPct`, `deviceId`, `siteId`, có `signature`/`nonce` | §4 | Thêm lớp Ingest Adapter ánh xạ; không bắt firmware đổi topic ở Phase 1 |
| 5 | §17 yêu cầu ACL giới hạn theo thiết bị, nhưng `mqtt_acl.json` đang cấp `#` (publish+subscribe) cho `web_manager` và `iot_ai_control` | §17 | Thu hẹp ACL cho backend/AI theo topic cụ thể |
| 6 | Meeting Room có "danh sách nhân viên" nhưng `users.zone_id` chỉ chứa một khu vực; tỷ lệ tham gia không tính được | §3, §13 | Thêm bảng `user_zones` + check-in tạm thời cho phòng họp |
| 7 | Ví dụ "nhiệt độ hiện tại 29°C → đề xuất 26°C" lẫn nhiệt độ phòng với setpoint; giới hạn bước 1–2°C không áp dụng được nếu không có setpoint hiện tại | §8B, §9 | Thêm `current_setpoint`; mọi giới hạn tính trên setpoint |
| 8 | Nút "Để sau" và bước "chuyển người tiếp theo" không có trạng thái/API tương ứng | §10, §11, §14 | Thêm trạng thái `SNOOZED`, `REASSIGNED`(sự kiện) và API snooze |
| 9 | Trạng thái đề xuất liệt kê nhưng không có luật chuyển trạng thái; không rõ "đánh giá lại" dẫn tới đâu | §11 | Thêm bảng chuyển trạng thái |
| 10 | COMPLETED chỉ khi có xác nhận thực thi, nhưng AC qua IR Blaster không có phản hồi → không bao giờ COMPLETED | §12 | Thêm `COMPLETED_UNVERIFIED` cho thiết bị một chiều |
| 11 | §8 cấm AI tự đổi mô hình/ngưỡng, Phase 6 lại "học từ dữ liệu" | §8, §19 | Làm rõ: huấn luyện offline, mô hình mới cần Admin duyệt |
| 12 | Phản ánh "cập nhật/rút lại" + "lưu lịch sử" nhưng bảng `user_feedback` không có trạng thái/phiên bản | §5, §13 | Thêm `status`, `supersedes_id`, `raw_comment`, `withdrawn_at` |
| 13 | Operator có thể phụ trách nhiều khu vực nhưng `users.zone_id` chỉ một giá trị | §3, §13 | Thêm bảng `zone_operators` |
| 14 | Ngưỡng cấu hình (số phản ánh tối thiểu, đồng thuận, timeout, cooldown…) được nhắc nhiều nơi nhưng không có chỗ lưu | §9, §13 | Thêm bảng cấu hình mặc định và `zone_settings` |
| 15 | Múi giờ: ví dụ dùng UTC (`Z`) nhưng phân tích "sáng/trưa/chiều" theo giờ văn phòng | §4, §6 | Thêm `timezone` cho office/zone |
| 16 | `manual-control` có thể vượt quy trình xác nhận; cách phát hiện người chỉnh tay chưa rõ | §14, §18 | Quy định quyền, audit, và phát hiện qua `ac/status` |
| 17 | "Không công khai phản ánh gắn danh tính" nhưng không rõ Admin có xem được không | §5, §16 | Admin chỉ xem tổng hợp; xem bản gốc cần quyền audit riêng |
| 18 | Rà soát theo rule broker: lệnh AC ở §12 thiếu `nonce` nên broker từ chối; ACL sensor `sp00x` đang ngược chiều `pub_c`/`sub_c`; HMAC, clientId anti-spoofing, brute-force đang tắt; key HMAC trùng clientId | §4, §12, §17 | Thêm khối "Quy tắc bắt buộc của broker", `climate_backend` riêng, `nonce`/chữ ký trong lệnh AC; ACL `sp00x` cần bạn quyết định (chưa sửa file broker) |
| 19 | Thiếu endpoint đăng ký sensor/AC, cấu hình khu vực, khóa điều khiển, duyệt mô hình (Phase 1 và §8 cần) | §14 | Bổ sung API |

### 1. Mục tiêu dự án

Xây dựng hệ thống theo dõi và tối ưu môi trường nhiệt độ, độ ẩm trong văn phòng.

**[SỬA]** Hệ thống phục vụ khoảng 40 nhân viên chia thành nhiều khu vực (mỗi khu vực từ vài người đến hơn 20 người), mỗi nhân viên sử dụng một máy tính và truy cập hệ thống qua trình duyệt.

Các nhiệm vụ chính:

1. Thu thập dữ liệu nhiệt độ và độ ẩm từ sensor qua MQTT.
2. Thu thập phản ánh của nhân viên về cảm giác nóng, lạnh hoặc thoải mái.
3. Phân tích ý kiến của nhân viên theo từng khu vực.
4. Tự xác định mức nhiệt độ phù hợp với đa số nhân viên.
5. Kết hợp dữ liệu sensor, lịch sử phản ánh, thời gian trong năm và dự báo thời tiết.
6. Dùng AI dự đoán nhiệt độ cài đặt phù hợp cho điều hòa.
7. Gửi Browser Notification đến người có trách nhiệm điều khiển điều hòa.
8. Yêu cầu người nhận xác nhận trước khi thực hiện điều chỉnh.
9. Lưu lại toàn bộ lịch sử phân tích, đề xuất, xác nhận và điều chỉnh.

### 2. Công nghệ sử dụng

Backend:
- Node.js.
- Express.js.
- MQTT Client: mqtt.js.
- Queue: BullMQ + Redis nếu cần xử lý tác vụ nền.
- WebSocket: Socket.IO hoặc SSE để cập nhật Dashboard.

MQTT Broker:
- **[SỬA]** Dùng lại broker hiện có `mqttBroker/MqttBroker1885.js` (Aedes: TLS ECDSA P-256, ACL theo clientId, chữ ký HMAC, chống replay/brute-force). Mosquitto/EMQX chỉ là phương án thay thế khi cần mở rộng, không làm trong phạm vi này.
- Mỗi thiết bị IoT có tài khoản/chứng chỉ riêng.
- Phân quyền publish/subscribe theo topic.

AI Service:
- Python.
- FastAPI.
- Scikit-learn hoặc XGBoost cho mô hình dự đoán ban đầu.
- Có thể bổ sung mô hình AI/LLM để phân tích nội dung phản ánh tự nhiên.

Database:
- **[SỬA]** MySQL (mặc định, đồng bộ với `web_manager` đang dùng mysql + knex) cho dữ liệu nghiệp vụ. PostgreSQL là phương án thay thế.
- Có thể dùng SQLite cho phiên bản thử nghiệm một máy chủ nhỏ (chỉ một tiến trình ghi).
- Redis dùng cho queue, cache và khóa xử lý nếu cần.

Frontend:
- HTML/CSS/JavaScript hoặc React.
- Browser Notification API.
- Service Worker + Web Push API.
- HTTPS bắt buộc cho môi trường production.

### 3. Quản lý khu vực văn phòng

Hệ thống phải hỗ trợ nhiều khu vực.

Ví dụ:

- Office A: 25 nhân viên, 2 sensor, 1 điều hòa.
- Office B: 15 nhân viên, 1 sensor, 1 điều hòa.
- Meeting Room: 1 sensor, 1 điều hòa.

Mỗi khu vực có:
- ID khu vực.
- Tên khu vực.
- Danh sách nhân viên.
- Danh sách sensor.
- Danh sách điều hòa.
- Người có quyền xác nhận điều chỉnh.
- Ngưỡng nhiệt độ tối thiểu/tối đa.
- Cấu hình độ ẩm mục tiêu.
- Cấu hình thời gian tối thiểu giữa hai lần điều chỉnh.
- **[SỬA]** Múi giờ (mặc định Asia/Ho_Chi_Minh). Dữ liệu lưu UTC, nhưng phân tích buổi sáng/trưa/chiều theo giờ địa phương của khu vực.

**[SỬA]** Quan hệ người dùng – khu vực:
- Mỗi nhân viên có một khu vực chính (home zone).
- Người có vai trò AC Operator có thể phụ trách nhiều khu vực (bảng `zone_operators`).
- Meeting Room không có nhân viên cố định. Nhân viên chỉ được phản ánh cho phòng họp khi đã check-in vào phòng đó (hết hạn tự động sau thời gian cấu hình). Tỷ lệ tham gia của phòng họp tính trên số người đã check-in (hoặc số người đếm được từ sensor nếu có), không tính trên tổng nhân viên.
- Một người tại một thời điểm chỉ được tính phiếu cho một khu vực.

Không được gộp phản ánh của các khu vực khác nhau vào cùng một nhóm tính toán.

### 4. Thu thập dữ liệu MQTT

Sensor gửi dữ liệu định kỳ, đề xuất ban đầu mỗi 30–60 giây.

Topic:

```text
office/{office_id}/zone/{zone_id}/sensor/{sensor_id}/telemetry
```

Payload:

```json
{
  "device_id": "sensor_001",
  "zone_id": "office_a",
  "temperature": 29.2,
  "humidity": 72.5,
  "timestamp": "2026-12-11T09:00:00Z",
  "battery": 95,
  "status": "online"
}
```

Backend phải:

- Kiểm tra thiết bị đã đăng ký.
- Kiểm tra quyền publish topic.
- Kiểm tra kiểu dữ liệu và giới hạn hợp lệ.
- Kiểm tra timestamp.
- Phát hiện dữ liệu trùng lặp.
- Phát hiện sensor mất kết nối.
- Lưu dữ liệu lịch sử.
- Tính nhiệt độ và độ ẩm đại diện cho khu vực.

Nếu một khu vực có nhiều sensor, cần tính toán dựa trên vị trí, độ tin cậy và độ lệch giữa các sensor. Không chỉ lấy trung bình nếu một sensor đang đo sai.

Có thể bổ sung topic:

```text
office/{office_id}/zone/{zone_id}/sensor/{sensor_id}/status
```

**[SỬA] Tương thích với hệ thống hiện có (Ingest Adapter):**

**Quy tắc bắt buộc của broker (`mqttBroker/MqttBroker1885.js`) mà mọi thành phần của hệ thống này phải tuân thủ:**

1. **mTLS ECDSA P-256**: mọi client (sensor, AC, Backend) phải có chứng chỉ ECDSA P-256 do CA của broker cấp. `clientId` phải trùng CN/fingerprint đã đăng ký trong `mqtt_device_certs.json`. RSA bị từ chối.
2. **ACL theo `clientId`, mặc định từ chối**: client không có mục trong `mqtt_acl.json` thì không publish/subscribe được. Wildcard: `+` là đúng một cấp, `#` là mọi cấp còn lại.
3. **Chống replay (`enableAttack`)**: mọi bản tin publish phải là JSON có `timestamp` (ISO hoặc epoch ms, lệch tối đa 300 giây so với giờ broker) và `nonce` không lặp lại trong 60 giây theo bộ ba clientId + topic + nonce. Thiếu một trong hai thì broker từ chối. Vì vậy **cả lệnh AC (§12) và bản tin status của AC cũng phải có `nonce`**. Đồng hồ thiết bị lệch quá 5 phút sẽ bị chặn, cần đồng bộ NTP.
4. **Chữ ký HMAC-SHA256 (`enableMessageAuthentication`)**: hiện broker đang tắt tùy chọn này. Khi bật, mọi bản tin phải có `keyId` và `signature` (HMAC của JSON đã chuẩn hóa, bỏ hai trường này), key lấy từ `mqtt_message_auth.json`. Yêu cầu của hệ thống này: **bật trên production**, và key phải là bí mật ngẫu nhiên, không được đặt giống clientId như `sp001data1` đang có.
5. **Anti-spoofing clientId (`enableClientID`)** và **chống brute-force**: hiện đang tắt. Bật trên production. Backend khi bị từ chối chứng chỉ phải dừng hẳn, không thử kết nối lại liên tục (để không bị khóa 15 phút).
6. Mỗi thiết bị mới (sensor, AC) hoặc dịch vụ mới cần đủ 5 bước đăng ký: cấp chứng chỉ, thêm fingerprint vào `mqtt_device_certs.json`, thêm `mqtt_users.json`, thêm `mqtt_client_ids.json`, thêm `mqtt_acl.json` (và key trong `mqtt_message_auth.json`). API đăng ký sensor/AC ở §14 chỉ ghi DB nghiệp vụ, **không tự sửa các file của broker**; Admin phải thực hiện các bước trên.

Quy ước topic hiện có (theo `mqttBroker/certs/CERTIFICATE_SETUP.md`): thiết bị publish telemetry lên `pub_c/{clientId}` và nhận lệnh trên `sub_c/{clientId}`. Logger và backend subscribe `pub_c/+`. Payload thiết bị dạng:

```json
{
  "messageId": "uuid", "timestamp": "2026-12-11T09:00:00Z", "nonce": "uuid", "sequence": 12,
  "deviceId": "sp001data1", "siteId": "office_a",
  "metrics": { "temperatureC": 29.2, "humidityPct": 72.5, "batteryPct": 95 },
  "status": "online", "keyId": "...", "signature": "..."
}
```

Quyết định cho Phase 1:
- Giữ nguyên topic và payload thiết bị hiện có. Không bắt đổi firmware.
- Backend có một lớp Ingest Adapter: nhận `pub_c/{clientId}`, tra bảng `sensors` (theo `device_id` = clientId) để biết `zone_id`/`office_id`, rồi chuẩn hóa về mô hình nội bộ `{sensor_id, zone_id, temperature, humidity, recorded_at, battery, status}`. Ánh xạ: `temperatureC→temperature`, `humidityPct→humidity`, `batteryPct→battery`, `timestamp→recorded_at`.
- Topic dạng `office/{office_id}/zone/{zone_id}/...` được giữ làm topic logic/chuẩn cho thiết bị mới và cho điều hòa (§12). Khi dùng, backend phải kiểm tra `zone_id` trong topic khớp với `zone_id` đã đăng ký của thiết bị; không khớp thì loại bỏ và ghi audit.
- Việc "kiểm tra quyền publish topic" do ACL của broker thực hiện; backend chỉ kiểm tra thêm sự khớp giữa topic, clientId và thiết bị đã đăng ký.
- Dữ liệu ngoài khoảng hợp lệ, hoặc `timestamp` lệch quá ngưỡng cấu hình so với giờ server, được lưu với `data_quality = invalid` và không dùng để ra quyết định.
- Chống trùng ở tầng lưu trữ dựa trên `messageId` (hoặc `device_id + recorded_at` nếu thiết bị không có). Broker chỉ chặn trùng `nonce` trong 60 giây; backend phải chặn trùng lâu hơn (ví dụ khi broker khởi động lại, cache replay bị xóa).
- Backend dùng **clientId riêng `climate_backend`** (chứng chỉ, ACL, key HMAC riêng). Không dùng lại `web_manager` hay `iot_ai_control`. ACL tối thiểu: subscribe `pub_c/+` và `office/+/zone/+/ac/+/status`; publish `sub_c/+` (nếu cần gửi lệnh cho sensor) và `office/+/zone/+/ac/+/command`.
- Mỗi bản tin backend publish (lệnh AC) cũng phải có `timestamp`, `nonce` (UUID mới mỗi lệnh, không dùng lại khi retry; retry dùng cùng `command_id` nhưng `nonce` mới) và chữ ký nếu broker bật HMAC.
- **Giả định đã chốt:** chứng chỉ, key HMAC, mật khẩu và ACL của broker (kể cả ACL `sp001data1`…`sp009data9` theo quy ước `pub_c` = thiết bị publish) do chủ dự án cấp và cấu hình riêng, được coi là đã hoàn thành. Code của contex_ai không chứa bí mật: toàn bộ đường dẫn chứng chỉ, `keyId`, key HMAC và thông tin kết nối đọc từ biến môi trường (`.env`, không commit), và không sửa file cấu hình của broker.
- Broker lưu replay cache trong bộ nhớ, `retain` không dùng. Sensor không được publish `retain`.

### 5. Thu thập phản ánh nhân viên

Mỗi nhân viên có tài khoản riêng và được gán vào một khu vực.

Giao diện phản ánh cần đơn giản, có thể sử dụng các lựa chọn:

- Rất lạnh.
- Hơi lạnh.
- Thoải mái.
- Hơi nóng.
- Rất nóng.

Có thể cho phép nhập nội dung tự do:

Ví dụ:
- "Hôm nay phòng hơi nóng."
- "Chỗ tôi ngồi khá lạnh."
- "Nhiệt độ hiện tại ổn."
- "Buổi chiều phòng nóng hơn buổi sáng."

Dữ liệu lưu:

```json
{
  "user_id": "user_001",
  "zone_id": "office_a",
  "feeling": "hot",
  "intensity": 2,
  "comment": "Buổi chiều phòng hơi nóng",
  "created_at": "2026-12-11T09:10:00Z"
}
```

**[SỬA]** Bảng quy đổi: `feeling` ∈ `cold | comfortable | hot`; `intensity` ∈ 1–2 (với `comfortable` là 0). Rất lạnh = cold/2, Hơi lạnh = cold/1, Thoải mái = comfortable/0, Hơi nóng = hot/1, Rất nóng = hot/2. (Ví dụ payload ở trên "hot, intensity 2" tương ứng "Rất nóng"; nếu nhân viên chọn "Hơi nóng" thì intensity = 1.)

Quy tắc:

- Mỗi phản ánh gắn với người dùng, khu vực và thời điểm.
- Có giới hạn tần suất phản ánh để tránh spam.
- Cho phép cập nhật hoặc rút lại phản ánh. **[SỬA]** Cập nhật tạo bản ghi mới trỏ `supersedes_id` về bản cũ; rút lại đặt `status = withdrawn`. Không xóa cứng.
- Lưu lịch sử nhưng không tính một người gửi nhiều lần thành nhiều phiếu. **[SỬA]** Trong mỗi cửa sổ thống kê, mỗi người chỉ có một phiếu hiệu lực: bản ghi mới nhất chưa bị rút lại.
- Phản ánh mới phải được ưu tiên hơn phản ánh cũ.
- Không công khai nội dung phản ánh gắn với danh tính nhân viên trên Dashboard chung. **[SỬA]** Admin và AC Operator chỉ xem số liệu tổng hợp. Chỉ vai trò có quyền audit riêng mới xem được phản ánh gốc kèm danh tính, và mỗi lần xem phải ghi audit log.

AI có thể phân tích nội dung tự do để chuyển thành cảm nhận có cấu trúc, nhưng phải giữ lại phản ánh gốc để đối chiếu.

### 6. Thuật toán xác định cảm nhận đa số

Không sử dụng trung bình số học đơn giản của nhiệt độ hoặc số lượng phản ánh.

Mỗi khu vực cần tính:

- Tỷ lệ người cảm thấy nóng.
- Tỷ lệ người cảm thấy lạnh.
- Tỷ lệ người cảm thấy thoải mái.
- Mức độ phản ánh.
- Số lượng người đã phản ánh.
- Tỷ lệ tham gia trên tổng số nhân viên.

Ví dụ:

| Cảm nhận | Số người |
|---|---:|
| Rất lạnh | 1 |
| Hơi lạnh | 3 |
| Thoải mái | 12 |
| Hơi nóng | 5 |
| Rất nóng | 2 |

Tổng số người phản ánh: 23.

Hệ thống nhận định khu vực đang có xu hướng thoải mái, nhưng vẫn có một nhóm cảm thấy nóng.

Yêu cầu thuật toán:

1. Phân tích phản ánh trong cửa sổ thời gian gần nhất, ví dụ 60 phút.
2. Áp dụng trọng số thời gian để giảm ảnh hưởng phản ánh cũ.
3. Phân tích xu hướng theo buổi sáng, trưa, chiều.
4. Không kết luận chắc chắn nếu số người phản ánh quá ít.
5. Phân biệt ý kiến đa số và nhóm thiểu số.
6. Không điều chỉnh điều hòa nếu mức độ đồng thuận chưa đủ hoặc dữ liệu không đáng tin cậy.

Cần lưu cả tỷ lệ phản ánh và mức độ tin cậy của kết luận.

### 7. Phân tích dữ liệu môi trường

Hệ thống kết hợp:

- Nhiệt độ trong phòng.
- Độ ẩm trong phòng.
- Xu hướng nhiệt độ trong 30–60 phút gần nhất.
- Số lượng người trong khu vực nếu có dữ liệu.
- Phản ánh nhân viên.
- Nhiệt độ ngoài trời.
- Độ ẩm ngoài trời.
- Dự báo thời tiết.
- Tháng hiện tại và thời điểm trong ngày.
- Lịch sử điều chỉnh điều hòa.

Thời tiết bên ngoài chỉ là yếu tố tham khảo. Nhiệt độ sensor trong phòng và cảm nhận nhân viên phải có trọng số quan trọng hơn.

Không được lấy tháng trong năm làm căn cứ duy nhất để quyết định nhiệt độ.

Dữ liệu thời tiết được lấy từ một Weather API thông qua Backend. Cần lưu nguồn dữ liệu và thời điểm cập nhật.

### 8. AI phân tích và dự đoán

Thiết kế AI Service riêng bằng Python.

Các chức năng:

**A. Phân loại phản ánh**

Input:
- Nội dung phản ánh.
- Cảm nhận lựa chọn.
- Khu vực.
- Thời điểm.

Output:
- cold / comfortable / hot.
- Mức độ cảm nhận.
- Confidence score.
- Nội dung chuẩn hóa.

**B. Dự đoán mức nhiệt phù hợp**

Input:
- Nhiệt độ phòng.
- Độ ẩm phòng.
- Lịch sử nhiệt độ.
- Lịch sử phản ánh.
- Thời gian trong ngày.
- Tháng hiện tại.
- Dữ liệu thời tiết.
- Nhiệt độ điều hòa hiện tại.

Output:

```json
{
  "zone_id": "office_a",
  "current_setpoint": 27,
  "recommended_setpoint": 26,
  "current_room_temperature": 29.2,
  "current_humidity": 72.5,
  "reason": "Phần lớn nhân viên cảm thấy hơi nóng",
  "confidence": 0.87,
  "suggested_action": "decrease_room_temperature",
  "data_quality": "good"
}
```

**C. Phân tích hiệu quả điều chỉnh**

Sau mỗi lần điều chỉnh:
- Theo dõi nhiệt độ thực tế.
- Theo dõi độ ẩm.
- Thu thập phản ánh mới.
- So sánh trước và sau điều chỉnh.
- Xác định thay đổi có cải thiện sự thoải mái hay không.

AI cần học từ dữ liệu lịch sử, nhưng không tự thay đổi mô hình hoặc ngưỡng an toàn khi chưa được quản trị viên phê duyệt. **[SỬA]** Cụ thể: việc học là huấn luyện offline theo yêu cầu hoặc theo lịch; mô hình mới được lưu với số phiên bản và chỉ được dùng sau khi Admin phê duyệt (có API duyệt/hoàn tác). Mô hình đang chạy không bao giờ tự cập nhật. Output của mô hình luôn bị chặn bởi giới hạn setpoint và bước điều chỉnh ở §9.

Giai đoạn đầu nên dùng Rule Engine kết hợp mô hình Machine Learning đơn giản. Chỉ huấn luyện mô hình dự đoán sau khi có đủ dữ liệu thực tế. Không yêu cầu LLM tự nghĩ ra nhiệt độ điều hòa.

### 9. Cơ chế đề xuất điều chỉnh điều hòa

Hệ thống chỉ tạo đề xuất khi:

- Dữ liệu sensor còn mới và hợp lệ.
- Có đủ số lượng phản ánh.
- Xu hướng nóng/lạnh đủ rõ.
- **[SỬA]** Mức đề xuất khác **setpoint hiện tại của điều hòa** một khoảng có ý nghĩa (không so với nhiệt độ phòng).
- Đã qua thời gian chờ sau lần điều chỉnh trước.
- Không có chế độ khóa điều khiển hoặc manual override.

Ví dụ:

Nhiệt độ phòng hiện tại: 29°C. Setpoint điều hòa hiện tại: 27°C.

Đa số nhân viên phản ánh hơi nóng.

AI đề xuất setpoint điều hòa: 26°C (giảm 1°C, nằm trong khoảng cho phép và trong giới hạn bước thay đổi).

Nếu mức lý tưởng vượt giới hạn bước (ví dụ cần giảm 3°C nhưng tối đa 2°C mỗi lần), hệ thống chỉ đề xuất mức đã bị chặn, các lần sau đánh giá lại sau thời gian chờ.

Hệ thống không lập tức thay đổi điều hòa. Thay vào đó tạo yêu cầu xác nhận.

Giới hạn điều khiển phải được cấu hình bởi quản trị viên, ví dụ:
- Khoảng setpoint cho phép: 24–28°C.
- Mỗi lần chỉ thay đổi tối đa 1–2°C.
- Không điều chỉnh liên tục.
- Có thời gian chờ sau khi điều chỉnh.
- Không vượt giới hạn do nhà sản xuất hoặc quản trị viên quy định.

Các con số trên là cấu hình khởi tạo để thử nghiệm, không phải chuẩn nhiệt độ bắt buộc.

**[SỬA]** Các tham số cấu hình theo khu vực (lưu trong `zone_settings`, Admin chỉnh được). Giá trị mặc định chỉ để thử nghiệm, cần duyệt:

| Tham số | Mặc định | Ý nghĩa |
|---|---|---|
| min_setpoint / max_setpoint | 24 / 28 °C | Khoảng setpoint cho phép |
| max_step | 2 °C | Thay đổi tối đa mỗi lần |
| min_adjustment_interval | 30 phút | Thời gian chờ sau điều chỉnh |
| feedback_window | 60 phút | Cửa sổ tính phản ánh |
| min_participants | 3 người và ≥ 30% khu vực | Dưới mức này không kết luận |
| consensus_threshold | ≥ 60% cùng phía (nóng hoặc lạnh) | Mức đồng thuận để đề xuất |
| sensor_stale_after | 5 phút | Quá thời gian này dữ liệu bị coi là stale |
| proposal_ttl | 15 phút | Thời hạn xác nhận mỗi người nhận |
| max_reassign | 2 lần | Sau đó chuyển sang thông báo Admin và hết hạn |
| snooze_duration | 10 phút | Thời gian "Để sau" |
| manual_override_pause | 60 phút | Tạm dừng đề xuất sau khi có chỉnh tay |
| reeval_temp_delta | 1.0 °C | Nhiệt độ phòng đổi quá mức này trong lúc chờ thì đánh giá lại |

### 10. Browser Notification và xác nhận

Khi có đề xuất mới:

1. Backend xác định người có quyền điều khiển trong khu vực.
2. Ưu tiên người đang phụ trách hoặc người được phân công.
3. Nếu nhiều người cùng có quyền, chọn một người theo cơ chế phân công.
4. Gửi Web Push Notification.
5. Người nhận mở thông báo hoặc xem Dashboard.
6. Hệ thống hiển thị lý do và nhiệt độ đề xuất.
7. Người nhận chọn xác nhận hoặc từ chối.
8. Nếu xác nhận, Backend kiểm tra lại dữ liệu và quyền trước khi gửi lệnh điều khiển.
9. Nếu từ chối, yêu cầu được lưu cùng lý do.
10. Nếu hết thời gian phản hồi, chuyển cho người tiếp theo (tối đa `max_reassign` lần) hoặc thông báo quản trị viên; hết lượt thì đề xuất chuyển `EXPIRED`.
11. **[SỬA]** Nếu người nhận chọn "Để sau", đề xuất chuyển `SNOOZED` trong `snooze_duration`, sau đó gửi nhắc lại đúng một lần và quay về `NOTIFIED`; vẫn bị giới hạn bởi `proposal_ttl` tổng.

Nội dung notification cần gần gũi, không mang tính máy móc.

Ví dụ:

"Phòng mình đang hơi nóng rồi! 🌡️

Hiện tại nhiệt độ khoảng 29°C và nhiều đồng nghiệp cảm thấy nóng.

AI đề xuất điều chỉnh điều hòa xuống 26°C để mọi người dễ chịu hơn.

Bạn có thể xác nhận giúp mình không?"

Các nút:

- Đồng ý, điều chỉnh xuống 26°C.
- Từ chối.
- Để sau.

Không gửi nhiều thông báo lặp lại cho cùng một đề xuất.

Yêu cầu kỹ thuật:

- Website sử dụng HTTPS.
- Hiển thị giải thích trước khi yêu cầu quyền notification.
- Đăng ký Service Worker.
- Đăng ký Web Push Subscription.
- Backend lưu subscription theo user và browser.
- Sử dụng VAPID cho Web Push.
- Xử lý subscription hết hạn hoặc bị thu hồi.
- Khi người dùng đang mở website, có thể dùng Socket.IO để cập nhật ngay.

Không được giả định rằng người dùng đã cấp quyền notification chỉ vì họ mở website lần đầu.

### 11. Quản lý xác nhận và chống xung đột

Mỗi đề xuất có trạng thái:

```text
PENDING
NOTIFIED
SNOOZED
ACCEPTED
REJECTED
EXPIRED
EXECUTING
COMPLETED
COMPLETED_UNVERIFIED
FAILED
CANCELLED
```

**[SỬA]** Luật chuyển trạng thái:

| Từ | Sang | Điều kiện |
|---|---|---|
| PENDING | NOTIFIED | Đã gửi thông báo cho người nhận |
| NOTIFIED | SNOOZED | Người nhận chọn "Để sau" |
| SNOOZED | NOTIFIED | Hết thời gian snooze, nhắc lại một lần |
| NOTIFIED / SNOOZED | ACCEPTED | Người có quyền xác nhận, kiểm tra lại dữ liệu hợp lệ |
| NOTIFIED / SNOOZED | REJECTED | Người có quyền từ chối (có lý do) |
| NOTIFIED / SNOOZED | NOTIFIED (người mới) | Hết `proposal_ttl`, còn lượt chuyển người |
| NOTIFIED / SNOOZED | EXPIRED | Hết lượt chuyển hoặc quá hạn tổng |
| PENDING / NOTIFIED / SNOOZED | CANCELLED | Admin hủy, hoặc đánh giá lại thấy không còn phù hợp, hoặc có chỉnh tay/khóa điều khiển |
| ACCEPTED | EXECUTING | Gửi lệnh qua AC Adapter |
| ACCEPTED | CANCELLED | Kiểm tra lại trước khi gửi: dữ liệu stale hoặc đã đổi quá `reeval_temp_delta` |
| EXECUTING | COMPLETED | Điều hòa phản hồi xác nhận setpoint mới |
| EXECUTING | COMPLETED_UNVERIFIED | Thiết bị một chiều, đã gửi thành công nhưng không có phản hồi (xem §12) |
| EXECUTING | FAILED | Quá thời gian chờ phản hồi hoặc thiết bị báo lỗi |

Trạng thái cuối: REJECTED, EXPIRED, COMPLETED, COMPLETED_UNVERIFIED, FAILED, CANCELLED.

Yêu cầu:

- Mỗi đề xuất chỉ được xác nhận một lần.
- Sử dụng transaction hoặc optimistic locking.
- Không cho hai người đồng thời xác nhận cùng một yêu cầu.
- Có thời hạn xác nhận.
- Nếu dữ liệu sensor thay đổi đáng kể trong lúc chờ xác nhận, phải đánh giá lại đề xuất.
- Nếu đã có một yêu cầu điều chỉnh đang chạy, không tạo lệnh xung đột.
- Có quyền hủy đề xuất bởi quản trị viên.

### 12. Điều khiển điều hòa

Cần xây dựng một AC Adapter độc lập.

Không phụ thuộc trực tiếp vào một hãng điều hòa.

Adapter chịu trách nhiệm:
- Kiểm tra trạng thái điều hòa.
- Đọc nhiệt độ cài đặt hiện tại.
- Gửi lệnh điều chỉnh.
- Xác nhận lệnh đã thực thi.
- Trả trạng thái lỗi nếu thiết bị không phản hồi.

Nếu thiết bị điều hòa hỗ trợ MQTT:

```text
office/{office_id}/zone/{zone_id}/ac/{ac_id}/command
```

Ví dụ:

```json
{
  "command_id": "cmd_001",
  "action": "set_temperature",
  "temperature": 26,
  "requested_by": "user_001",
  "proposal_id": "proposal_001",
  "timestamp": "2026-12-11T09:30:00Z",
  "nonce": "b1c2d3e4-uuid",
  "keyId": "climate_backend",
  "signature": "hmac-sha256 hex"
}
```

**[SỬA]** `nonce` là bắt buộc để qua kiểm tra replay của broker (§4); `keyId` và `signature` bắt buộc khi broker bật HMAC. `command_id` là khóa idempotency của thiết bị AC (nhận lại cùng `command_id` thì không thực thi lần hai). Thiết bị AC cũng là client broker riêng: ACL chỉ cho subscribe topic `command` của chính nó và publish topic `status` của chính nó, và bản tin status cũng phải có `timestamp` + `nonce` (+ chữ ký).

Topic trạng thái:

```text
office/{office_id}/zone/{zone_id}/ac/{ac_id}/status
```

Nếu điều hòa không hỗ trợ MQTT, triển khai Adapter tương ứng qua IR Blaster, Modbus, API hãng sản xuất hoặc thiết bị trung gian.

Không được đánh dấu COMPLETED chỉ vì đã gửi lệnh. Phải có xác nhận thực thi hoặc trạng thái phản hồi phù hợp.

**[SỬA]** Với thiết bị một chiều (IR Blaster, không đọc lại được trạng thái): bảng `ac_devices` có cờ `supports_feedback = false`. Khi gửi lệnh thành công, trạng thái là `COMPLETED_UNVERIFIED`, không phải COMPLETED. Hệ thống ghi rõ trên Dashboard là chưa xác minh, và chỉ đánh giá gián tiếp qua xu hướng nhiệt độ phòng ở §8C. `current_setpoint` của thiết bị loại này là giá trị hệ thống tự theo dõi, có thể sai nếu người dùng bấm remote, nên cần Admin/Operator hiệu chỉnh khi nghi ngờ.

Payload trạng thái điều hòa (`.../ac/{ac_id}/status`) tối thiểu gồm: `ac_id`, `power`, `setpoint`, `mode`, `last_command_id` (để đối chiếu lệnh đã thực thi), `timestamp`, `source` (`remote_command` hoặc `manual`).

### 13. Database Schema

Thiết kế các bảng:

**users**
- id
- username
- display_name
- email
- role (admin | employee | ac_operator)
- zone_id (khu vực chính; null với Admin)
- is_active
- created_at

**[SỬA] zone_operators**
- zone_id
- user_id
- priority (thứ tự chuyển người khi hết hạn)
- is_active

**[SỬA] user_zone_presence** (check-in phòng họp/khu vực tạm)
- id
- user_id
- zone_id
- checked_in_at
- expires_at

**zones**
- id
- office_id
- name
- timezone
- min_setpoint
- max_setpoint
- target_humidity
- min_adjustment_interval
- created_at

**[SỬA] zone_settings** (các tham số ở bảng §9: max_step, min_participants, consensus_threshold, sensor_stale_after, proposal_ttl, max_reassign, snooze_duration, manual_override_pause, reeval_temp_delta, control_locked, override_until, updated_by, updated_at)

**sensors**
- id
- zone_id
- device_id (khớp clientId của broker)
- mqtt_topic
- location_label (vị trí trong khu vực)
- weight (trọng số khi tổng hợp)
- calibration_offset
- last_seen_at
- status

**sensor_readings**
- id
- sensor_id
- zone_id
- temperature
- humidity
- recorded_at
- received_at
- data_quality

**user_feedback**
- id
- user_id
- zone_id
- feeling
- intensity
- comment (bản gốc, không sửa)
- normalized_comment
- ai_classification
- ai_confidence
- status (active | withdrawn | superseded)
- supersedes_id
- withdrawn_at
- created_at

**ac_devices**
- id
- zone_id
- device_id
- integration_type
- supports_feedback
- current_setpoint
- status
- last_seen_at

**climate_analysis**
- id
- zone_id
- temperature
- humidity
- hot_ratio
- cold_ratio
- comfortable_ratio
- participant_count
- confidence
- recommended_setpoint
- reason
- created_at

**adjustment_proposals**
- id
- zone_id
- current_setpoint
- recommended_setpoint
- ac_device_id
- analysis_id
- reason
- confidence
- status
- version (optimistic locking)
- assigned_user_id
- reassign_count
- snoozed_until
- expires_at
- created_at

**[SỬA] notifications**
- id
- proposal_id
- user_id
- channel (webpush | socket)
- status (sent | failed | read)
- retry_count
- created_at

**[SỬA] ai_models**
- id
- name
- version
- status (draft | approved | active | retired)
- approved_by
- approved_at
- metrics

**adjustment_confirmations**
- id
- proposal_id
- user_id
- decision
- reason
- confirmed_at

**ac_commands**
- id
- proposal_id
- ac_device_id
- command_payload
- status
- executed_at
- error_message

**push_subscriptions**
- id
- user_id
- endpoint
- subscription_data
- browser_info
- created_at
- updated_at

**weather_readings**
- id
- office_id (thời tiết theo địa điểm văn phòng, dùng chung cho các khu vực)
- source (tên Weather API)
- outdoor_temperature
- outdoor_humidity
- weather_condition
- forecast_at
- fetched_at

**audit_logs**
- id
- user_id
- action
- object_type
- object_id
- details
- created_at

Các bảng cần có index theo zone_id, sensor_id, user_id và timestamp phù hợp với truy vấn thực tế.

### 14. Node.js Backend API

Authentication:
- POST /api/auth/login
- POST /api/auth/logout
- GET /api/auth/me

User:
- GET /api/users
- GET /api/users/:id
- PUT /api/users/:id
- PUT /api/users/:id/zone

Zone:
- GET /api/zones
- GET /api/zones/:id
- GET /api/zones/:id/dashboard

Feedback:
- POST /api/feedback
- GET /api/feedback/history
- PUT /api/feedback/:id
- DELETE /api/feedback/:id

Climate:
- GET /api/climate/current/:zoneId
- GET /api/climate/history/:zoneId
- GET /api/climate/recommendation/:zoneId

Proposal:
- GET /api/proposals
- GET /api/proposals/:id
- POST /api/proposals/:id/accept
- POST /api/proposals/:id/reject
- POST /api/proposals/:id/cancel
- **[SỬA]** POST /api/proposals/:id/snooze

**[SỬA]** Quản trị (chỉ Admin):
- GET/POST/PUT /api/admin/zones, /api/admin/zones/:id/settings
- GET/POST/PUT /api/admin/sensors (đăng ký sensor, gán khu vực, offset, trọng số)
- GET/POST/PUT /api/admin/ac-devices
- PUT /api/admin/zones/:id/zone-operators
- POST /api/zones/:id/control-lock (khóa/mở khóa điều khiển tự động)
- GET /api/admin/ai-models, POST /api/admin/ai-models/:id/approve, POST /api/admin/ai-models/:id/rollback
- POST /api/presence/check-in, POST /api/presence/check-out (phòng họp)

Notification:
- POST /api/push/subscribe
- DELETE /api/push/unsubscribe
- GET /api/notifications

AC:
- GET /api/ac/:id/status
- POST /api/ac/:id/manual-control

**[SỬA]** `manual-control` chỉ dành cho AC Operator của khu vực đó hoặc Admin. Vẫn phải qua AC Adapter, kiểm tra giới hạn setpoint do quản trị đặt, ghi audit log, và kích hoạt `manual_override_pause` (hủy các đề xuất đang chờ của khu vực). Nó không dùng để vượt quy trình xác nhận của đề xuất AI. Đề xuất AI luôn phải đi qua accept/reject.

AI:
- POST /internal/ai/analyze
- POST /internal/ai/predict
- POST /internal/ai/evaluate

Các API nội bộ AI phải được bảo vệ, không cho trình duyệt gọi trực tiếp.

### 15. Python AI Service API

POST /analyze-feedback

Phân tích nội dung phản ánh và trả về nhãn cảm nhận.

POST /predict-temperature

Dự đoán mức nhiệt độ điều hòa phù hợp dựa trên dữ liệu môi trường và phản ánh.

POST /evaluate-adjustment

Đánh giá hiệu quả sau khi điều chỉnh.

GET /health

Kiểm tra trạng thái AI Service.

AI Service không được tự gửi lệnh điều khiển điều hòa. Mọi quyết định điều khiển phải đi qua Node.js Backend.

### 16. Dashboard

Dashboard quản trị:
- Danh sách khu vực.
- Nhiệt độ và độ ẩm hiện tại.
- Trạng thái sensor.
- Nhiệt độ cài đặt của điều hòa.
- Tỷ lệ người nóng/lạnh/thoải mái.
- Đề xuất AI.
- Lịch sử điều chỉnh.
- Lịch sử xác nhận.
- Trạng thái kết nối MQTT.
- Trạng thái AI Service.

Dashboard nhân viên:
- Xem nhiệt độ và độ ẩm khu vực.
- Gửi phản ánh.
- Xem trạng thái đề xuất.
- Nhận thông báo.
- Không được xem danh tính và nội dung riêng tư của người khác.

Dashboard người điều khiển:
- Xem yêu cầu đang chờ.
- Xem lý do đề xuất.
- Xác nhận hoặc từ chối.
- Xem lịch sử điều chỉnh.

### 17. Bảo mật

- MQTT sử dụng TLS khi truyền qua mạng.
- Mỗi thiết bị có tài khoản riêng.
- ACL giới hạn topic theo thiết bị.
- **[SỬA]** Thu hẹp `mqtt_acl.json`: hiện `web_manager` và `iot_ai_control` đang được publish/subscribe `#`. Cần thay bằng danh sách topic cụ thể (backend: subscribe `pub_c/+` hoặc topic telemetry và status, publish topic command của AC; AI Service không cần kết nối MQTT vì mọi lệnh đi qua Backend). `iot_data_logger` chỉ subscribe telemetry/status.
- Không cho trình duyệt kết nối MQTT bằng tài khoản thiết bị.
- API sử dụng JWT hoặc session an toàn.
- Phân quyền Admin, Employee, AC Operator.
- HTTPS cho toàn bộ website và API.
- Bảo vệ API nội bộ AI.
- Giới hạn tần suất gửi phản ánh.
- Kiểm tra dữ liệu đầu vào.
- Chống replay command bằng command_id và timestamp.
- Không để AI tự ý thay đổi cấu hình an toàn.
- Ghi audit log mọi thao tác điều chỉnh.

### 18. Xử lý lỗi và vận hành

- Sensor mất kết nối: đánh dấu dữ liệu stale, không dùng dữ liệu cũ để ra quyết định mới.
- AI Service lỗi: dùng Rule Engine dự phòng hoặc không tạo đề xuất.
- MQTT mất kết nối: tự reconnect và xử lý dữ liệu theo chính sách chống trùng.
- Notification lỗi: ghi nhận và thử gửi lại có giới hạn.
- Người xác nhận không phản hồi: hết hạn và chuyển người phụ trách.
- Điều hòa không phản hồi: đánh dấu FAILED, thông báo quản trị viên.
- Database lỗi: không gửi lệnh điều khiển khi không thể ghi nhận lịch sử.
- Người dùng điều chỉnh thủ công: tạm dừng đề xuất tự động trong khoảng thời gian cấu hình. **[SỬA]** Phát hiện bằng hai cách: (1) `manual-control` từ API; (2) bản tin `ac/status` có setpoint khác kỳ vọng mà `last_command_id` không khớp lệnh nào của hệ thống (`source = manual`). Thiết bị một chiều không phát hiện được cách (2), chỉ Operator báo thủ công.
- **[SỬA]** Khi hết hạn nhiều lần (`max_reassign`) hoặc AC FAILED, thông báo cho Admin một lần, không lặp lại.

### 19. Các giai đoạn triển khai

**Phase 1 – IoT Data Collection**
- MQTT Broker.
- Đăng ký sensor.
- Nhận dữ liệu nhiệt độ và độ ẩm.
- Lưu Database.
- Dashboard theo dõi sensor.

**Phase 2 – User Feedback**
- Đăng nhập nhân viên.
- Gửi phản ánh.
- Tổng hợp phản ánh theo khu vực.
- Thống kê nóng/lạnh/thoải mái.

**Phase 3 – AI Recommendation**
- AI phân tích phản ánh.
- Rule Engine.
- Weather API.
- Dự đoán nhiệt độ đề xuất.
- Chưa điều khiển điều hòa tự động.

**Phase 4 – Browser Notification**
- Service Worker.
- Web Push.
- Phân công người xác nhận.
- Accept/Reject.
- Timeout và chuyển người nhận.

**Phase 5 – AC Integration**
- Kết nối AC Adapter.
- Gửi lệnh sau khi xác nhận.
- Nhận trạng thái thực thi.
- Lưu lịch sử.

**Phase 6 – AI Optimization**
- Học từ dữ liệu thực tế (huấn luyện offline, mô hình mới chỉ dùng sau khi Admin duyệt, xem §8).
- Đánh giá mức độ thoải mái.
- Tối ưu đề xuất theo khu vực và thời gian.
- Đánh giá độ chính xác của dự đoán.

### 20. Tiêu chí nghiệm thu

- Nhận và lưu dữ liệu MQTT chính xác.
- Phát hiện sensor mất kết nối.
- Nhân viên gửi phản ánh thành công.
- Không tính trùng phản ánh của cùng người trong cùng kỳ thống kê.
- Phân tích riêng từng khu vực.
- AI không đề xuất vượt ngưỡng an toàn.
- Chỉ người có quyền mới được xác nhận.
- Không cho phép xác nhận trùng.
- Browser Notification hoạt động sau khi người dùng cấp quyền.
- Chỉ gửi lệnh điều hòa sau xác nhận hợp lệ.
- Có thể truy xuất toàn bộ lịch sử đề xuất và điều chỉnh.
- Hệ thống vẫn hoạt động an toàn khi MQTT, AI hoặc AC Adapter bị lỗi.

### 21. Nguyên tắc phát triển

Ưu tiên tính ổn định, khả năng giải thích và kiểm soát của con người.

AI là công cụ hỗ trợ quyết định, không phải thành phần có quyền điều khiển trực tiếp.

Không xây dựng mô hình AI phức tạp ngay từ đầu. Hãy thu thập dữ liệu thực tế, sử dụng Rule Engine làm baseline, sau đó huấn luyện và đánh giá mô hình Machine Learning khi có đủ dữ liệu.
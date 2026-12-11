# SPEC: SMART OFFICE CLIMATE ASSISTANT
## Hệ thống AI phân tích nhiệt độ, độ ẩm và điều phối điều hòa văn phòng

### 1. Mục tiêu dự án

Xây dựng hệ thống theo dõi và tối ưu môi trường nhiệt độ, độ ẩm trong văn phòng.

Hệ thống phục vụ văn phòng có hơn 20 nhân viên, mỗi nhân viên sử dụng một máy tính và truy cập hệ thống qua trình duyệt.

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
- Mosquitto hoặc EMQX.
- Mỗi thiết bị IoT có tài khoản riêng.
- Phân quyền publish/subscribe theo topic.

AI Service:
- Python.
- FastAPI.
- Scikit-learn hoặc XGBoost cho mô hình dự đoán ban đầu.
- Có thể bổ sung mô hình AI/LLM để phân tích nội dung phản ánh tự nhiên.

Database:
- PostgreSQL hoặc MySQL cho dữ liệu nghiệp vụ.
- Có thể dùng SQLite cho phiên bản thử nghiệm một máy chủ nhỏ.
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

Quy tắc:

- Mỗi phản ánh gắn với người dùng, khu vực và thời điểm.
- Có giới hạn tần suất phản ánh để tránh spam.
- Cho phép cập nhật hoặc rút lại phản ánh.
- Lưu lịch sử nhưng không tính một người gửi nhiều lần thành nhiều phiếu.
- Phản ánh mới phải được ưu tiên hơn phản ánh cũ.
- Không công khai nội dung phản ánh gắn với danh tính nhân viên trên Dashboard chung.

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

AI cần học từ dữ liệu lịch sử, nhưng không tự thay đổi mô hình hoặc ngưỡng an toàn khi chưa được quản trị viên phê duyệt.

Giai đoạn đầu nên dùng Rule Engine kết hợp mô hình Machine Learning đơn giản. Chỉ huấn luyện mô hình dự đoán sau khi có đủ dữ liệu thực tế. Không yêu cầu LLM tự nghĩ ra nhiệt độ điều hòa.

### 9. Cơ chế đề xuất điều chỉnh điều hòa

Hệ thống chỉ tạo đề xuất khi:

- Dữ liệu sensor còn mới và hợp lệ.
- Có đủ số lượng phản ánh.
- Xu hướng nóng/lạnh đủ rõ.
- Mức đề xuất khác nhiệt độ hiện tại một khoảng có ý nghĩa.
- Đã qua thời gian chờ sau lần điều chỉnh trước.
- Không có chế độ khóa điều khiển hoặc manual override.

Ví dụ:

Nhiệt độ hiện tại: 29°C.

Đa số nhân viên phản ánh hơi nóng.

AI đề xuất nhiệt độ điều hòa: 26°C.

Hệ thống không lập tức thay đổi điều hòa. Thay vào đó tạo yêu cầu xác nhận.

Giới hạn điều khiển phải được cấu hình bởi quản trị viên, ví dụ:
- Khoảng setpoint cho phép: 24–28°C.
- Mỗi lần chỉ thay đổi tối đa 1–2°C.
- Không điều chỉnh liên tục.
- Có thời gian chờ sau khi điều chỉnh.
- Không vượt giới hạn do nhà sản xuất hoặc quản trị viên quy định.

Các con số trên là cấu hình khởi tạo để thử nghiệm, không phải chuẩn nhiệt độ bắt buộc.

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
10. Nếu hết thời gian phản hồi, chuyển cho người tiếp theo hoặc thông báo quản trị viên.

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
ACCEPTED
REJECTED
EXPIRED
EXECUTING
COMPLETED
FAILED
CANCELLED
```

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
  "timestamp": "2026-12-11T09:30:00Z"
}
```

Topic trạng thái:

```text
office/{office_id}/zone/{zone_id}/ac/{ac_id}/status
```

Nếu điều hòa không hỗ trợ MQTT, triển khai Adapter tương ứng qua IR Blaster, Modbus, API hãng sản xuất hoặc thiết bị trung gian.

Không được đánh dấu COMPLETED chỉ vì đã gửi lệnh. Phải có xác nhận thực thi hoặc trạng thái phản hồi phù hợp.

### 13. Database Schema

Thiết kế các bảng:

**users**
- id
- username
- display_name
- email
- role
- zone_id
- is_active
- created_at

**zones**
- id
- office_id
- name
- min_setpoint
- max_setpoint
- target_humidity
- min_adjustment_interval
- created_at

**sensors**
- id
- zone_id
- device_id
- mqtt_topic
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
- comment
- ai_classification
- ai_confidence
- created_at

**ac_devices**
- id
- zone_id
- device_id
- integration_type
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
- reason
- confidence
- status
- assigned_user_id
- expires_at
- created_at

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
- zone_id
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

Notification:
- POST /api/push/subscribe
- DELETE /api/push/unsubscribe
- GET /api/notifications

AC:
- GET /api/ac/:id/status
- POST /api/ac/:id/manual-control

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
- Người dùng điều chỉnh thủ công: tạm dừng đề xuất tự động trong khoảng thời gian cấu hình.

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
- Học từ dữ liệu thực tế.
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
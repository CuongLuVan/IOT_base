# Smart Office Climate Assistant

Cài đặt theo [info.md](info.md). Toàn bộ code nằm trong thư mục này; không sửa `web_manager`, `mqttBroker` hay thư mục khác.

```
contex_ai/
  backend/     Node.js (Express, mqtt.js, Socket.IO, knex, web-push) + giao diện web (public/)
  ai_service/  Python FastAPI: /analyze-feedback, /predict-temperature, /evaluate-adjustment, /health
```

## Chạy thử (SQLite, không cần broker)

```bash
cd backend
npm install
cp .env.example .env        # điền JWT_SECRET (>= 32 ký tự), INTERNAL_API_TOKEN, AI_INTERNAL_TOKEN
npm run seed                # tạo dữ liệu mẫu, in mật khẩu ngẫu nhiên MỘT lần
npm start                   # http://localhost:4300

cd ../ai_service
python -m venv .venv && .venv/Scripts/pip install -r requirements.txt
AI_INTERNAL_TOKEN=... .venv/Scripts/python -m uvicorn app.main:app --port 8001
```

Không đặt `AI_SERVICE_URL` thì backend dùng Rule Engine nội bộ (info.md §18). `AC_SIMULATE=true` để thử luồng điều hòa mà không cần MQTT.

Kiểm thử: `cd backend && npm test` (24 test), `cd ai_service && python -m pytest` (18 test).

## Kết nối broker thật

Đặt `MQTT_ENABLED=true` và các biến `MQTT_*` trong `.env` (chứng chỉ, key, HMAC do chủ dự án cấp; không có bí mật nào trong repo). Backend dùng `clientId` riêng `climate_backend`, cần được đăng ký ở broker theo mục "Quy tắc bắt buộc của broker" trong info.md §4. Backend không sửa file cấu hình broker.

## Ánh xạ với spec

| Spec | Nơi cài đặt |
|---|---|
| §4 thu thập MQTT, kiểm tra, chống trùng, mất kết nối | `backend/src/services/ingest.js`, `aggregation.js` |
| §5–§6 phản ánh, đồng thuận đa số | `services/feedback.js`, `voting.js` |
| §7–§9 phân tích, Rule Engine, điều kiện đề xuất | `services/analysis.js`, `ruleEngine.js`, `weather.js` |
| §10–§11 thông báo, trạng thái, khóa lạc quan | `services/notify.js`, `proposals.js`, `public/sw.js` |
| §12 AC Adapter | `services/acAdapter.js`, `acStatus.js` |
| §13 CSDL | `src/migrate.js` |
| §14 API | `src/routes/` |
| §15 AI Service | `ai_service/app/` |
| §18 vận hành | `jobs/scheduler.js`, `context.js` |

## Chưa được kiểm chứng với hệ thống thật

Đã chạy test tự động và thử server + AI service trên máy, nhưng chưa thử: kết nối tới broker thật (mTLS/ACL/HMAC), gửi Web Push thật (cần HTTPS + VAPID), MySQL, Weather API, và điều hòa thật (IR/Modbus cần bridge riêng gắn vào `ctx.bridges`). Nút trong thông báo chỉ mở trang; việc xác nhận luôn diễn ra trong ứng dụng sau khi đăng nhập.

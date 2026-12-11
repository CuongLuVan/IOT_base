# Audit: các ứng dụng đang dùng MongoDB như thế nào

Phạm vi: `web_manager/` và `mqttClient/`, không tính `node_modules`, `public/` và file minified. MySQL không thuộc phạm vi này và không bị sửa.

## 1. Nơi dùng MongoDB

| Ứng dụng | Thư viện | File |
|---|---|---|
| web_manager | `mongodb@^6.18` (native driver) | `server/services/mongo/mongoClient.js` (singleton, `getCollection`), `server/services/mongo/deviceHistory.js`, `server/services/mongo/dataQuery.js`, `server/controllers/mongodb.controller.js`, `server/workers/mongoCsvExport.worker.js` (worker thread) |
| mqttClient | `mongoose@^5.11.8` | `app/models/*.model.js` (7 model), `cron/models/dataDelete.js`, `LissenAndReply.js`, `server.js`, `app/index.js`, `controllers/*.js`, `routes/*.js` |

Thay đổi trong code ứng dụng (không đổi logic nghiệp vụ):
- `web_manager/server/services/mongo/mongoClient.js`, `server/workers/mongoCsvExport.worker.js`: `require('mongodb')` → `require('db-adapter')`. Khi `DB_DRIVER` là engine nhúng thì không bắt buộc có `MONGODB_URI`.
- `web_manager/package.json`: thêm `"db-adapter": "file:../packages/db-adapter"`.
- `mqttClient/package.json`: `"mongoose"` → `file:../packages/db-adapter-mongoose`, mongoose 5 gốc thành `"mongoose-original": "npm:mongoose@^5.11.8"`. Không sửa file `.js` nào của mqttClient.

## 2. Tính năng đang dùng

### web_manager (driver gốc)
- `MongoClient(uri, {maxPoolSize, serverSelectionTimeoutMS})`, `connect`, `db(name).collection(name)`, `close`.
- `createIndex({topic: 1, time: -1})`.
- `find(filter, {projection})`: `$or`, `$exists`, `$gte/$lt`, dot notation (`content.payload.va`), projection gồm cả include lẫn `_id: 0`.
- Cursor: `.sort().limit().batchSize().maxTimeMS()`, `for await`, `close()`.
- `aggregate(pipeline, {allowDiskUse: true})` với `$match`, `$sort`, `$limit`, `$group` (`$sum`, `$avg`), `$dateToString` có `timezone: 'Asia/Ho_Chi_Minh'`, `$convert` (`onError`, `onNull`), `$cond`, `$ne`, `$project` có field tính toán, rồi `toArray` hoặc `for await` trong worker thread.
- Kiểu dữ liệu: Date, ObjectId, số, chuỗi.

### mqttClient (mongoose 5)
- `mongoose.set('useCreateIndex')`, `connect(uri, {useNewUrlParser, useUnifiedTopology})` rồi `.then`, `mongoose.now`.
- Schema: `String`, `Number`, `Boolean`, `Object` (Mixed), `default` (giá trị cố định `Date.now()` lúc nạp file). Không dùng `required`, validator, middleware, populate, virtual hay timestamps.
- Model: `insertMany` (có callback, có `{ordered: false}`), `find` (có callback, `.sort().limit().exec(cb)`, `.then`), `findOne`, `findOneAndUpdate` (update dạng `{read: true}`), `findByIdAndUpdate(id, update, {new, upsert})`, `update`, `remove`, `new Model().save(cb)`.
- Tên collection sinh bằng pluralize của mongoose 5 (`chat_data` → `chat_datas`, `vote_page` → `vote_pages`…). Shim sinh đúng các tên này nên dữ liệu cũ vẫn dùng được.

### Đoạn code có sẵn hoạt động bất thường (không sửa, chỉ ghi nhận)
Shim giữ đúng hành vi của mongoose 5 cho các đoạn này; test đã kiểm tra:
- `controllers/chat.controller.js` và `routes/commentBlog.js`:
  - `find({content: {$coment_tag: null}})` luôn lỗi (`unknown operator: $coment_tag`, code 2).
  - `findByIdAndUpdate(id, {$content: {...}}, …)` không làm gì: strict mode bỏ path không có trong schema.
  - Biến `chatRooms` chưa được khai báo.
- `controllers/history.controller.js` require `../models/history.model` (file không tồn tại) và dùng `Status` mà không khai báo.
- **Tên collection lệch giữa hai ứng dụng:** model `sensor_data` của mqttClient ghi vào collection `sensor_datas` (pluralize của mongoose 5). deviceHistory của web_manager lại đọc `MONGODB_DEVICE_COLLECTION`, mặc định là `sensor_data`. Cần đặt `MONGODB_DEVICE_COLLECTION=sensor_datas`, nếu không trang lịch sử thiết bị sẽ trống. Lỗi này có từ trước và xảy ra với mọi `DB_DRIVER`, kể cả `mongodb`.

## 3. Tiến trình cùng mở database

| Tiến trình | Đọc / ghi |
|---|---|
| `mqttClient/server.js` (API) | đọc / ghi |
| `mqttClient/LissenAndReply.js` (logger MQTT, chạy song song) | ghi `sensor_data` liên tục |
| `web_manager` (API) | đọc, tạo index |
| worker thread xuất CSV của `web_manager` | đọc |

→ Có ít nhất **3 tiến trình** cùng dùng một database, nên chỉ `sqlite_json1`, `sqlite` và `lmdb` đáp ứng được. RocksDB và NeDB chỉ dùng được khi một tiến trình duy nhất mở `DB_PATH`.

## 4. Môi trường đích

- Linux ARM, RAM 256 MB. Repo không ghi phiên bản Node.js (web_manager: `"node": ">= 6.9.0"`). Hai package mới yêu cầu Node ≥ 18. Với Node ≥ 22.13, SQLite dùng `node:sqlite` có sẵn, không cần thư viện native.
- Máy phát triển và kiểm thử: Windows x64, Node 24.18. **Chưa chạy thử trên thiết bị ARM.**

## 5. Engine

| Engine | Thư viện Node | Bảo trì | ARM | Nhiều tiến trình | Kết luận |
|---|---|---|---|---|---|
| SQLite / SQLite + JSON1 | `node:sqlite` (có sẵn trong Node ≥ 22.13) hoặc `better-sqlite3` | còn | `node:sqlite`: có sẵn; `better-sqlite3`: có bản build sẵn hoặc build từ source | có (WAL + `busy_timeout`) | dùng được |
| LMDB | `lmdb` (lmdb-js) | còn | có bản build sẵn | có | dùng được |
| RocksDB | `rocksdb` (Level) | **ngừng phát triển** (upstream đánh dấu discontinued) | có bản build sẵn linux-arm/arm64 | **không** (file LOCK) | dùng được, có giới hạn |
| NeDB | `@seald-io/nedb` (JS thuần) | còn | có (không native) | **không** (adapter tự quản LOCK) | dùng được, chỉ cho dữ liệu nhỏ |
| UnQLite | `unqlite` trên npm | không | phải build native: `npm install` thất bại (node-gyp); package cũng không có API duyệt cursor | — | **unavailable**: Factory báo lỗi rõ ràng, không làm adapter giả |

## 6. Tính năng đang dùng × engine

✅ hỗ trợ · ⚠️ hỗ trợ một phần · ❌ không hỗ trợ

| Tính năng | mongodb | sqlite_json1 | sqlite | lmdb | rocksdb | nedb | unqlite |
|---|---|---|---|---|---|---|---|
| CRUD + upsert, lỗi 11000 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ |
| Query operator đang dùng (`$or $exists $gte $lt $ne`, dot notation) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ |
| find + projection + sort/limit/batchSize | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ |
| `maxTimeMS` | ✅ | ⚠️ kiểm tra giữa các lô | ⚠️ | ⚠️ | ⚠️ | ⚠️ | ❌ |
| `for await` cursor, `close` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ |
| aggregate của dataQuery (`$group $dateToString+timezone $convert $cond`) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ |
| `allowDiskUse` | ✅ | ⚠️ bỏ qua, sort/group trong RAM có giới hạn | ⚠️ | ⚠️ | ⚠️ | ⚠️ | ❌ |
| `createIndex({topic:1,time:-1})` | ✅ | ✅ index thật | ⚠️ chỉ lưu định nghĩa | ⚠️ | ⚠️ | ⚠️ | ❌ |
| Unique index | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ |
| Worker thread CSV đọc song song | ✅ | ✅ | ✅ | ✅ | ⚠️ chỉ đọc, dữ liệu tại lúc mở | ⚠️ chỉ đọc, dữ liệu tại lúc mở | ❌ |
| Nhiều tiến trình (mục 3) | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ |
| Mongoose: model, Schema, query, save, callback | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ |
| ObjectId / Date round-trip, dữ liệu còn sau restart | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ |
| Transaction / session | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |

Hiện hai ứng dụng không dùng transaction, `$lookup` hay populate.

## 7. Khác với yêu cầu ban đầu (new_prompt.md)

- **Index phụ cho engine không phải SQL** (sqlite, lmdb, rocksdb, nedb): chưa làm. `createIndex` chỉ lưu định nghĩa, truy vấn vẫn quét toàn bộ collection, nên kết quả đúng nhưng chậm khi dữ liệu lớn. Muốn có index thật thì dùng `sqlite_json1`.
- **Unique index** chỉ có trên `sqlite_json1`. Engine khác báo `NotSupportedError` thay vì không kiểm tra trùng.
- **Giới hạn theo byte** cho cursor và aggregation: chưa có. Hiện chỉ giới hạn theo số document (`DB_MAX_SORT_DOCS`, `DB_MAX_GROUPS`) và chia lô (`DB_BATCH_SIZE`).
- Chưa kiểm thử trên thiết bị ARM 256 MB thật.

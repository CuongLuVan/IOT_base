# db-adapter: thay MongoDB bằng database nhúng

`web_manager` và `mqttClient` vẫn gọi API MongoDB như cũ. Biến `DB_DRIVER` chọn nơi lưu dữ liệu:

| `DB_DRIVER` | Lưu ở đâu | Thư viện cần cài thêm |
|---|---|---|
| `mongodb` (mặc định) | MongoDB server như trước | không (driver gốc / mongoose 5 gốc) |
| `sqlite_json1` (**khuyên dùng**) | 1 file SQLite, lọc/sắp xếp bằng SQL + index thật | không, nếu Node ≥ 22.13 (`node:sqlite`); Node cũ hơn: `better-sqlite3` |
| `sqlite` | 1 file SQLite, lọc bằng JavaScript | như trên |
| `lmdb` | thư mục LMDB | `lmdb` |
| `rocksdb` | thư mục RocksDB | `rocksdb` |
| `nedb` | thư mục, 1 file / collection | `@seald-io/nedb` |
| `unqlite` | **không dùng được**: Factory báo lỗi (xem [audit.md](audit.md)) | — |

MySQL (knex / mysql / squel) không bị thay đổi.

## Cài đặt

```bash
# mqttClient: "mongoose" trỏ tới packages/db-adapter-mongoose, mongoose 5 gốc là "mongoose-original"
cd mqttClient && npm install

# web_manager
cd web_manager && yarn install
```

Chỉ cài thư viện của engine được chọn, **trong thư mục ứng dụng**, ví dụ:

```bash
cd mqttClient && npm install lmdb        # DB_DRIVER=lmdb
cd web_manager && yarn add lmdb
```

Nếu thiếu thư viện, ứng dụng dừng khi khởi động và báo đúng lệnh cần cài. Không có chuyện tự chuyển sang engine khác.

## Cấu hình (.env của từng ứng dụng)

File mẫu có chú thích đầy đủ: [mqttClient/.env.sample](../../mqttClient/.env.sample), [web_manager/.env.sample](../../web_manager/.env.sample).

```env
DB_DRIVER=sqlite_json1
DB_PATH=/var/lib/iot/iot.db      # sqlite*: đường dẫn file; lmdb / rocksdb / nedb: thư mục
# Hai ứng dụng muốn dùng chung dữ liệu thì phải trỏ cùng DB_PATH (chỉ sqlite*, lmdb làm được).

DB_QUERY_TIMEOUT_MS=5000         # chờ khóa ghi tối đa (SQLite busy_timeout, khóa ghi trong tiến trình)
DB_SQLITE_CACHE_KIB=2048         # cache trang SQLite mỗi kết nối
DB_SQLITE_SYNCHRONOUS=FULL       # FULL | NORMAL (NORMAL nhanh hơn, có thể mất giao dịch cuối khi mất điện)
DB_MAX_SORT_DOCS=100000          # sort trong JS: số document tối đa (vượt thì lỗi code 292, như MongoDB)
DB_MAX_GROUPS=100000             # $group: số nhóm tối đa
DB_BATCH_SIZE=500                # số document mỗi lô trước khi nhường event loop
DB_LMDB_MAP_SIZE_MB=1024         # kích thước tối đa của file LMDB
DB_DEBUG=false                   # true: log SQL / kết nối (không log mật khẩu)
```

web_manager đọc lịch sử thiết bị từ `MONGODB_DEVICE_COLLECTION`, mặc định là `sensor_data`. mqttClient ghi vào `sensor_datas` (tên collection do mongoose 5 tự đặt), nên cần đặt `MONGODB_DEVICE_COLLECTION=sensor_datas`. Xem [audit.md](audit.md).

Biến MongoDB giữ nguyên tên: `MONGODB_URI`, `MONGODB_DB`, `MONGODB_MAX_POOL_SIZE`, `MONGODB_SERVER_SELECTION_TIMEOUT_MS` (web_manager), `APP_MONGO*` (mqttClient). Với engine nhúng, URI chỉ dùng để lấy tên database. web_manager không cần `MONGODB_URI` khi `DB_DRIVER` khác `mongodb`.

`DB_DRIVER` sai, thiếu `DB_PATH` hoặc thiếu thư viện: ứng dụng dừng ngay với thông báo rõ ràng.

## Chọn engine

| Nhu cầu | Engine |
|---|---|
| `web_manager` + `mqttClient` (server.js, LissenAndReply.js) cùng đọc/ghi một dữ liệu | `sqlite_json1` (hoặc `sqlite`, `lmdb`) |
| Collection lớn (sensor_data nhiều triệu bản tin), truy vấn theo topic / thời gian | `sqlite_json1`: chỉ engine này có index thật |
| Chỉ một tiến trình, dữ liệu nhỏ | engine nào cũng được |

RocksDB và NeDB **chỉ cho một tiến trình** mở `DB_PATH` (file LOCK). Tiến trình thứ hai bị từ chối với lỗi `DriverUnavailableError`, dữ liệu không bị hỏng. Riêng worker thread xuất CSV của web_manager (cùng tiến trình) mở chỉ đọc: thấy dữ liệu tại lúc mở, không ghi được.

## Tương thích

Mọi kết quả dưới đây được so sánh tự động với MongoDB thật (mongodb-memory-server) và mongoose 5.11.8 thật: giá trị, thứ tự field, tên lỗi và mã lỗi.

| Nhóm | Hỗ trợ |
|---|---|
| CRUD | `insertOne/Many` (ordered / unordered, lỗi 11000), `find`, `findOne`, `countDocuments`, `estimatedDocumentCount`, `distinct`, `updateOne/Many`, `replaceOne`, `deleteOne/Many`, `findOneAndUpdate/Replace/Delete`, `bulkWrite`, upsert |
| Query | `$eq $ne $gt $gte $lt $lte $in $nin $and $or $nor $not $exists $type $all $elemMatch $size $regex $options $mod $comment`; dot notation, mảng, null ≠ thiếu field, so sánh theo nhóm kiểu BSON |
| Update | `$set $unset $inc $mul $min $max $rename $currentDate $setOnInsert $push($each $slice $sort $position) $addToSet $pop $pull $pullAll`; thứ tự field mới theo thứ tự từ điển như MongoDB ≥ 5 |
| Projection | include, exclude, dot notation, `$slice` |
| Cursor | `sort skip limit project batchSize maxTimeMS map hint(bỏ qua) next hasNext toArray forEach close stream`, `for await` |
| Aggregation | stage `$match $project $addFields $set $unset $sort $skip $limit $count $group $unwind $replaceRoot $replaceWith`; expression số học, so sánh, logic, chuỗi, mảng, `$cond $ifNull $convert $toX $dateToString(timezone) $year…$second`; accumulator `$sum $avg $min $max $first $last $push $addToSet $count` |
| Index | `createIndex`, `createIndexes`, `indexes`, `listIndexes`, `dropIndex(es)` (xem giới hạn) |
| Kiểu BSON | ObjectId, Date, Long, Decimal128, Binary, RegExp, Timestamp, MinKey/MaxKey: lưu và đọc lại đúng kiểu |
| Mongoose 5 (mqttClient) | `Schema` (String, Number, Boolean, Date, ObjectId, Mixed/Object, Array, default, required, enum, min/max, minlength/maxlength, match, validate, timestamps, index/unique), `model` (tên collection pluralize như mongoose 5), `connect` + buffering, `find/findOne/findById` + `sort/select/limit/skip/lean/exec(cb)`, `insertMany`, `create`, `save`, `update/updateOne/updateMany`, `findOneAndUpdate`, `findByIdAndUpdate`, `remove/deleteOne/deleteMany`, `countDocuments`, `distinct`, `exists`, `aggregate`, CastError / ValidationError / strict giống mongoose 5 |

Không hỗ trợ: báo `NotSupportedError` (code `DB_ADAPTER_NOT_SUPPORTED`), không bao giờ bỏ qua âm thầm.
- Stage `$lookup $facet $bucket $out $merge $geoNear…`, operator `$where $expr $text $jsonSchema`, geo, `$bit*`.
- Positional update (`a.$`, `a.$[]`), update pipeline, `arrayFilters`, collation.
- Transaction / session (`startSession`).
- Mongoose: middleware (`pre/post`), `virtual`, `populate`, plugin, sub-document schema, Map.

## Giới hạn theo engine

| | sqlite_json1 | sqlite | lmdb | rocksdb | nedb |
|---|---|---|---|---|---|
| Nhiều tiến trình cùng `DB_PATH` | có (WAL) | có (WAL) | có | **không** | **không** |
| Index phụ (`createIndex`) | **index thật** (expression index) | chỉ lưu định nghĩa | chỉ lưu định nghĩa | chỉ lưu định nghĩa | chỉ lưu định nghĩa |
| Unique index | có | `NotSupportedError` | `NotSupportedError` | `NotSupportedError` | `NotSupportedError` |
| Lọc / sắp xếp | SQL (+ kiểm tra lại bằng JS) | quét + JS | quét + JS | quét + JS | quét + JS |
| RAM | thấp | thấp | thấp (mmap) | 8 MB cache + 4 MB write buffer | **toàn bộ collection nằm trong RAM** |
| Ghi nguyên tử | transaction SQLite | transaction SQLite | transaction LMDB | từng lệnh | từng lệnh |

- "Chỉ lưu định nghĩa": `createIndex` thành công và `indexes()` trả đúng, nhưng truy vấn vẫn quét cả collection. Với `sensor_data` lớn (deviceHistory đọc tới `DEVICE_STATS_MAX_SCAN` = 3.000.000 bản tin), mỗi yêu cầu sẽ chậm trên ARM; hãy dùng `sqlite_json1`.
- `sqlite_json1` dùng `ORDER BY` của SQL chỉ khi SQL sắp đúng như MongoDB. Nếu field sort có mảng, object, Long, Decimal… thì sort bằng JS (giới hạn `DB_MAX_SORT_DOCS`).
- `maxTimeMS`: kiểm tra giữa các lô (`DB_BATCH_SIZE`). Hết giờ thì lỗi code 50 (`MaxTimeMSExpired`) như MongoDB.
- Không có `allowDiskUse`: sort / group chạy trong RAM, có giới hạn `DB_MAX_SORT_DOCS` và `DB_MAX_GROUPS`.
- Thông báo lỗi (message) có thể khác MongoDB, nhưng tên lỗi và `code` giống nhau (11000, 2, 9, 14, 40, 50, 66, 292…).

## Kiểm thử

```bash
cd packages/db-adapter
npm test                   # 200 test: mọi kịch bản trên 5 engine, so với MongoDB thật
npm run test:integration   # code thật của mqttClient + web_manager, so với DB_DRIVER=mongodb

cd packages/db-adapter-mongoose
npm test                   # 60 test: model của mqttClient, so với mongoose 5.11.8 thật
```

Lần chạy đầu, `mongodb-memory-server` tải MongoDB (khoảng 600 MB).

# Cấp phát chứng chỉ MQTT trên nhiều server

Tài liệu cho người triển khai và vận hành: PKI service, Broker Registry, web_manager và các backend MQTT (mqttClient, AI_server) chạy trên các máy khác nhau.

## 1. Kiến trúc

```
 Backend instance (mqttClient-1, AI_server-1, web_manager ...)
   │ tools/mqtt-enroll.js: sinh key TẠI CHỖ, chỉ gửi CSR
   ▼ HTTPS + JWT admin
 web_manager  ── lớp điều phối (saveCertificateMqtt, /api/mqtt-clients)
   │  services/mqttProvisioning: state machine + DB mqtt_client_provisioning
   ├──► PKI service (PkiService/)            HTTPS + mTLS, scope pki:*
   │      giữ ca.key, chỉ ký CSR ECDSA P-256
   └──► Broker Registry (mqttBroker/registry) HTTPS + mTLS, scope broker:*
          chạy CÙNG máy broker, là nơi duy nhất ghi mqtt_*.json,
          chặn kết nối mới + ngắt phiên khi thu hồi
```

- web_manager **không** đọc `ca.key`, **không** ghi file cấu hình broker và **không** đọc `mqtt_acl.json`. Broker thực thi ACL. Trước khi gửi lệnh, web_manager chỉ kiểm tra quyền nghiệp vụ: vai trò của tài khoản trên thiết bị và topic lệnh của chính thiết bị lấy từ DB.
- Xác thực giữa các dịch vụ dùng mTLS bằng **CA dịch vụ riêng**, khác CA MQTT. CN của chứng chỉ client là danh tính của dịch vụ gọi. Phân quyền theo file policy `{ "<CN>": ["scope", ...] }` trên từng server; policy không hỗ trợ wildcard.
- Mỗi clientId (instance dịch vụ, thiết bị, tài khoản) có certificate, key và ACL riêng. Hai instance chạy đồng thời phải dùng hai clientId khác nhau, ví dụ `iot_data_logger-1` và `iot_data_logger-2`.

## 2. Trạng thái cấp phát

Bảng `mqtt_client_provisioning` (migration `20261218090000_mqtt_provisioning.js`) lưu mỗi thao tác `register`, `renew` hoặc `rotate` thành một dòng:

| Trạng thái | Ý nghĩa |
|---|---|
| `PENDING` | Đã ghi yêu cầu, chưa ký |
| `ISSUED` | PKI đã ký, broker chưa xác nhận |
| `ACTIVE` | Broker đã ghi và đọc lại đăng ký. **Chỉ trạng thái này được báo là thành công** |
| `FAILED` | Một bước lỗi. `retryable=1` thì được chạy tiếp; ngược lại là lỗi cuối và clientId được giải phóng |
| `REVOKED` | Đã thu hồi, hoặc bị thay bằng thế hệ mới (`revoke_reason=superseded`) |

Cơ chế chống trùng:
- `idempotency_key` là unique. Gửi lại cùng `Idempotency-Key` sẽ chạy tiếp hoặc phát lại đúng thao tác đó.
- `inflight_client_id` là unique. Mỗi clientId chỉ có một thao tác đang chạy; yêu cầu song song nhận `409 client_busy`.
- PKI idempotent theo `requestId`: mất phản hồi rồi gửi lại thì nhận **cùng** certificate. Registry idempotent theo clientId + fingerprint và theo `Idempotency-Key`.
- Client HTTP thử lại khi lỗi mạng, 408/425/429 hoặc 5xx, giữ nguyên `Idempotency-Key`. Lỗi 4xx khác không thử lại.

### Đối soát (reconciler)

Chạy mỗi `MQTT_PROVISIONING_RECONCILE_MS` (mặc định 5 phút) hoặc qua `POST /api/mqtt-clients/reconcile`. Các bước:
1. Chạy tiếp các dòng `PENDING`/`ISSUED` bị kẹt và các dòng `FAILED` đã đến hạn thử lại (backoff mũ, tối đa 8 lần).
2. Hoàn tất các lần thu hồi bị gián đoạn: ý định thu hồi được ghi trước khi gọi broker.
3. Với dòng `ACTIVE`: đăng ký lại nếu broker thiếu entry hoặc fingerprint khác; đẩy lại ACL nếu lệch. DB là nguồn sự thật.
4. Với dòng `REVOKED`: kiểm tra broker còn chấp nhận chứng chỉ không, và gửi lại lệnh thu hồi tới PKI nếu trước đó chưa ghi được.
5. Báo các entry `source=provisioning` mà DB không biết (orphan). Chỉ thu hồi chúng khi `MQTT_PROVISIONING_REMOVE_ORPHANS=true`.
6. Xóa key ESP đã hết hạn bàn giao.

## 3. Hai cách cấp key

| | CSR (`key_mode=csr`) | Server sinh key (`server_generated`) |
|---|---|---|
| Dùng cho | Backend service: bắt buộc | ESP chưa hỗ trợ CSR; tài khoản người dùng |
| Key nằm ở | Chỉ trên máy client | web_manager sinh key trong RAM, niêm phong AES-256-GCM (`PROVISIONING_SEAL_KEY`) |
| Gia hạn | `renew`: CSR từ **cùng** key | Không có, vì server không giữ key ESP. Dùng `rotate` |

**Bàn giao key cho ESP** (`saveCertificateMqtt`):
- Key chỉ được trả khi đăng ký đã `ACTIVE`, và chỉ cho người tạo yêu cầu.
- Tối đa 3 lần nhận, hết hạn sau 30 phút. Mỗi lần nhận cấp một handover token mới; token cũ mất hiệu lực.
- Sau khi gửi cấu hình tới thiết bị thành công, admin UI gọi `POST /api/mqtt-clients/handover/confirm` để xóa key. Nếu không xác nhận, reconciler xóa key khi hết hạn.
- Khóa HMAC và mật khẩu cũ vẫn được giữ để dùng khi `rotate`.

**Giới hạn EEPROM** (`packages/mqtt-credentials` `MTLS_LIMITS`):
- `ca.crt` ≤ 703 B, certificate ≤ 767 B, key SEC1 không kèm public key ≤ 255 B (thực tế khoảng 130 B).
- PKI kiểm tra certificate và root CA. web_manager kiểm tra lại cả ba trước khi bàn giao.

## 4. API

### web_manager `/api/mqtt-clients`

Cần JWT admin (`authorizeMqtt`). Các thao tác thay đổi trạng thái cần header `Idempotency-Key`.

| Method | Đường dẫn | Mô tả |
|---|---|---|
| POST | `/register` | `{client_id, kind: service\|device\|account, key_mode, csr?, acl, label?, validity_days?}` |
| PUT | `/:clientId/acl` | `{publish: [], subscribe: []}`. DB lưu trước, sau đó đẩy tới broker |
| POST | `/:clientId/renew` | `{csr, grace_seconds?}`: cùng key. Mặc định chứng chỉ cũ còn hiệu lực thêm 24 giờ |
| POST | `/:clientId/rotate` | `{csr?, grace_seconds?}`: key mới. Mặc định 1 giờ, thiết bị 7 ngày, tài khoản 0 |
| POST | `/:clientId/revoke` | `{reason}`: broker đưa vào deny-list, xóa entry, ngắt phiên; sau đó PKI ghi nhận và DB chuyển `REVOKED` |
| GET | `/:clientId` | Trạng thái hiện tại và thao tác gần nhất |
| POST | `/handover/claim`, `/handover/confirm` | `{token}` |
| POST | `/reconcile` | `{remove_orphans?}` |

`POST /api/document/saveCertificateMqtt` và `getCertificateMqtt` giữ nguyên các trường trả về, thêm `status`, `provisioning_id` và `handover`. `getCertificateMqtt` không bao giờ trả private key. Khi lỗi, response có `{error, code, retryable, provisioning: {status, failed_stage}}`; gửi lại cùng `request_id` hoặc cùng `mqtt_id` sẽ chạy tiếp thao tác cũ thay vì tạo bản trùng.

### PKI service

| Scope | Endpoint |
|---|---|
| `pki:sign` | `POST /v1/certificates/sign` (cần `Idempotency-Key`). Profile `device` (3650 ngày, giới hạn ESP), `service` (90/397), `account` (365/397) |
| `pki:revoke` | `POST /v1/certificates/revoke` |
| `pki:read` | `GET /v1/certificates/:serial`, `GET /v1/revocations`, `GET /v1/ca` |

CSR chỉ được chấp nhận khi: chữ ký hợp lệ, khóa P-256, subject đúng `CN=<clientId>`. Extension trong CSR bị bỏ qua; chứng chỉ luôn là `clientAuth`, `CA:FALSE`.

### Broker Registry

| Scope | Endpoint |
|---|---|
| `broker:register` | `PUT /v1/clients/:id` (cần `Idempotency-Key`). Trả `confirmed: true` sau khi đọc lại file. Thay fingerprint khác cần `replaceFingerprint256`, kèm `graceSeconds` nếu muốn giữ chứng chỉ cũ thêm một thời gian |
| `broker:acl` | `PUT /v1/clients/:id/acl` với `mode: replace\|merge`. `ownedSource` ngăn ghi đè rule của nguồn khác |
| `broker:revoke` | `POST /v1/clients/:id/revoke`: ghi `mqtt_revoked.json` trước, sau đó xóa entry rồi ngắt phiên |
| `broker:read` | `GET /v1/clients/:id`, `GET /v1/clients?source=` |

Broker (MqttBroker1885 và AedesBroker):
- Từ chối fingerprint có trong `mqtt_revoked.json`. Nếu file này hỏng, broker từ chối mọi kết nối (fail closed).
- Chấp nhận `previousFingerprint256` cho tới `previousValidUntil`.
- Cứ `BROKER_SESSION_SWEEP_MS` (mặc định 30 giây), broker ngắt các phiên không còn hợp lệ: bị thu hồi hoặc hết thời gian ân hạn.

MosquittoBroker chưa đọc deny-list và không bị registry ngắt phiên; xem `MosquittoBroker/README.md`.

## 5. Cấu hình từng server

Mỗi server chỉ nhận đúng file và bí mật của nó.

| Server | Biến môi trường | Bí mật giữ |
|---|---|---|
| PKI | `PKI_CA_CERT`, `PKI_CA_KEY`, `PKI_CA_CHAIN?`, `PKI_DATA_DIR`, `PKI_PORT`, `PKI_TLS_CA/CERT/KEY`, `PKI_POLICY` | `ca.key`, key TLS của PKI |
| Broker | `BROKER_REGISTRY_PORT`, `BROKER_REGISTRY_TLS_CA/CERT/KEY`, `BROKER_REGISTRY_POLICY`, `BROKER_SESSION_SWEEP_MS`; `certs/server.key` + `certs/ca.crt` cho MQTTS | `server.key`, key TLS của registry; **không có `ca.key`** |
| web_manager | `PKI_URL`, `BROKER_REGISTRY_URL`, `SERVICE_TLS_CA/CERT/KEY`, `PROVISIONING_SEAL_KEY`; MQTT client: `MQTT_CREDENTIALS_DIR` hoặc `MQTT_TLS_CA/CERT/KEY` | key dịch vụ, seal key, key MQTT của chính nó |
| mqttClient | `MQTT_CREDENTIALS_DIR` (logger), `MQTT_CONTEXT_CREDENTIALS_DIR` (context engine, clientId khác) | key MQTT của chính nó |
| AI_server | `MQTT_CREDENTIALS_DIR` hoặc `MQTT_TLS_CA/CERT/KEY` | key MQTT của chính nó |

Đường dẫn chứng chỉ MQTT client của backend đã tách khỏi PKI: không còn mặc định trỏ vào `mqttBroker/certs`. Các biến cũ `MQTT_CA_CERT`, `MQTT_CLIENT_CERT`, `MQTT_CLIENT_KEY` vẫn được nhận; `MQTT_CERTS` không còn được dùng.

### Tạo CA dịch vụ (mTLS giữa các server)

```bash
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out service-ca.key
openssl req -x509 -new -key service-ca.key -subj /CN=iot-service-ca -days 1825 -out service-ca.crt
# lặp lại cho từng dịch vụ: CN = tên trong policy (web_manager, pki, broker-registry)
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out web_manager.key
openssl req -new -key web_manager.key -subj /CN=web_manager -out web_manager.csr
printf 'subjectAltName=DNS:web.internal\nextendedKeyUsage=clientAuth,serverAuth\n' > svc.ext
openssl x509 -req -in web_manager.csr -CA service-ca.crt -CAkey service-ca.key -set_serial 0x$(openssl rand -hex 16) -days 397 -extfile svc.ext -out web_manager.crt
```

Chứng chỉ server của PKI và registry cần SAN khớp hostname trong `PKI_URL` và `BROKER_REGISTRY_URL`. Ví dụ policy: `PkiService/policy.example.json`, `mqttBroker/registry/policy.example.json`.

### Đăng ký một backend instance

```bash
export WEB_MANAGER_TOKEN=...            # access token admin
node tools/mqtt-enroll.js register --client-id iot_data_logger-1 --dir /etc/iot/mqtt \
     --url https://web.example/api --subscribe 'pub_c/+' --subscribe 'devices/+/data'
node tools/mqtt-enroll.js renew  --client-id iot_data_logger-1 --dir /etc/iot/mqtt --url ...
node tools/mqtt-enroll.js rotate --client-id iot_data_logger-1 --dir /etc/iot/mqtt --url ...
```

Key mới được giữ ở `client.key.pending` cho tới khi server trả `ACTIVE`. Chạy lại lệnh sau khi lỗi mạng sẽ gửi cùng request, cùng `Idempotency-Key`.

## 6. Thay đổi cấu trúc CA

Trước khi đổi root, thêm intermediate hoặc đổi khóa CA, chạy:

```bash
node PkiService/bin/check-ca-chain.js --chain current-chain.pem --key ca.key --candidate new-chain.pem
```

- Chain hiện tại hoặc chain mới không hợp lệ thì lệnh trả exit code 1. Các lỗi được kiểm tra: không phải P-256, không phải CA, sai chữ ký, hết hạn, khóa không khớp, root > 703 B.
- `comparison.rootChanged=true` nghĩa là mọi thiết bị và backend phải được nạp CA mới **trước** khi chuyển.
- Thêm intermediate (cùng root) không ảnh hưởng thiết bị, nhưng broker phải chấp nhận cả chain.
- PKI service cũng tự chạy kiểm tra này khi khởi động và không chạy nếu CA không hợp lệ.

## 7. Chuyển đổi từ luồng cũ

- Các entry đã có trong `mqtt_*.json` (không có `source`) vẫn hoạt động. Reconciler bỏ qua chúng vì không thuộc `source=provisioning`.
- Chuyển từng backend sang chứng chỉ riêng bằng `mqtt-enroll`, đặt `MQTT_CREDENTIALS_DIR`, khởi động lại, sau đó thu hồi chứng chỉ cũ.
- Gỡ `ca.key` khỏi máy broker và máy web_manager; chỉ giữ trên máy PKI.

## 8. Kiểm thử

```bash
node --test packages/mqtt-credentials/test/*.test.js packages/service-mesh/test/*.test.js
node --test PkiService/test/*.test.js mqttBroker/test/*.test.js
node --test web_manager/test/mqttProvisioning.test.js
```

Các test dùng PKI, registry, router và HTTP client thật, chạy cùng tiến trình. Phần mạng được giả lập lỗi theo hai kiểu: mất yêu cầu và mất phản hồi. Phạm vi:
- cấp bằng CSR; cấp key cho ESP và bàn giao;
- PKI hoặc broker mất phản hồi: không tạo chứng chỉ hoặc entry trùng;
- reconciler chạy tiếp và sửa sai lệch;
- gia hạn, xoay khóa với thời gian ân hạn;
- thu hồi: deny-list, ngắt phiên, thu hồi bị gián đoạn;
- mTLS thật và phân quyền theo scope;
- kiểm tra CA chain và giới hạn EEPROM.

Cần OpenSSL CLI trên máy PKI và trong môi trường test.

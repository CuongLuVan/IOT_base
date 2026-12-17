// Automatic renewal / key rotation of the device's mTLS client certificate
// through the broker's renewal gateway (mqttBroker/registry/renewalGateway.js).
//
// Only the TLS identity changes: MTLS_CLIENT_CERT_ADDRESS and, on a key
// rotation, MTLS_PRIVATE_KEY_ADDRESS. The CA, the HMAC message key
// (MESSAGE_AUTH_*) and the Ascon keys are never written here.
//
// Every CERT_RENEW_CHECK_INTERVAL_MS (or the gateway's checkIntervalHours):
//   GET /v1/self/renewal over mTLS with the current certificate. renewNow (within
//   renewBeforeDays of notAfter, or an admin request) starts a renewal; while
//   the gateway is unreachable the local CERT_RENEW_BEFORE_DAYS decides.
//
// Renewal, safe against resets and power loss at every step:
//   1. KEY_READY   request id (+ new P-256 key and its public point) stored in the
//                  staging record (NVS / LittleFS, atomic) BEFORE the request:
//                  after a reset the SAME request is replayed and the gateway /
//                  PKI answer with the same certificate.
//   2. POST /v1/self/renew {requestId, publicKey, pop}  (pop = ECDSA by the new key
//                  over "iot-cert-renew-v1|clientId|requestId|sha256hex(publicKey)",
//                  packages/mqtt-credentials verifyRenewalPop). Same-key renewal
//                  sends only the request id.
//   3. CERT_READY  certificate checked (P-256 point = our key, notAfter in the
//                  future, fits the EEPROM region) and stored in the record.
//   4. The next MQTT connects use the new pair. The broker still accepts the old
//                  certificate (grace period), so after CERT_RENEW_TRIAL_FAILURES
//                  refusals the device goes back to it and reports the failure.
//   5. VERIFIED    the broker accepted the new certificate: recorded, then the
//                  pair is written to EEPROM in one commit, read back, and only
//                  then the record is cleared. A reset between these steps redoes
//                  the copy at the next boot. The old key is never erased before
//                  the new pair is in EEPROM.
// The broker retires the old certificate as soon as the device connects with the
// new one (registry retirePrevious).
//
// Expired certificate: the normal gateway refuses it; with
// CERT_RENEW_ALLOW_RECOVERY the device tries /v1/self/recover, which only works
// after an administrator issued a recovery ticket for exactly this certificate.
// TLS verification of the broker is never relaxed on the device.
//
// This file is identical in DeviceIOT and DeviceIOT8266 (tools/check_shared_files.sh).

#include <ArduinoJson.h>
#include <memory>
#include <new>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

#include "CertDer.h"
#include "Clock.h"
#include "DebugInfo.h"
#include "Memory.h"
#include "MqttInternal.h"
#include "MqttPlatform.h"
#include "PemCheck.h"
#include "TaskWatchdog.h"

namespace mqtt {
namespace cert_renewal {

#if ENABLE_CERT_RENEWAL

namespace {

constexpr uint32_t kMagic = 0x31545243UL;  // "CRT1"
constexpr uint8_t kVersion = 1;
constexpr size_t kRequestIdLength = 16;  // 12 random bytes, base64url
constexpr int64_t kDaySeconds = 86400;
constexpr const char* kPopContext = "iot-cert-renew-v1";

enum Stage : uint8_t { kNone = 0, kKeyReady = 1, kCertReady = 2, kVerified = 3 };

// The staged renewal (mqtt_platform::StageStore). About 1.1 KB, on the heap
// only while it is used.
struct Record {
    uint32_t magic;
    uint8_t version;
    uint8_t stage;
    uint8_t rotate;    // 1: the new key is in `key`; 0: same key (EEPROM)
    uint8_t recovery;  // requested through /v1/self/recover
    char requestId[kRequestIdLength + 1];
    uint8_t publicKey[65];  // new key's point (rotate)
    char key[MTLS_PRIVATE_KEY_MAX_LENGTH + 1];
    char cert[MTLS_CLIENT_CERT_MAX_LENGTH + 1];
    uint32_t crc;  // CRC-32 of the bytes before it
};

struct Runtime {
    bool booted = false;
    uint32_t nextCheckMs = 0;
    uint32_t retryMs = CERT_RENEW_RETRY_MIN_MS;
    uint32_t intervalMs = CERT_RENEW_CHECK_INTERVAL_MS;
    bool trialActive = false;  // the next connects use the staged certificate
    uint8_t trialFailures = 0;
    bool reportFailure = false;
    char lastError[64] = "";
};

Runtime rt;
mqtt_platform::StageStore store;

void wipeBytes(void* data, size_t length)
{
    volatile uint8_t* p = static_cast<volatile uint8_t*>(data);
    for (size_t i = 0; i < length; ++i) p[i] = 0;
}

void wipeString(String& text)
{
    for (unsigned i = 0; i < text.length(); ++i) text.setCharAt(i, '\0');
    text = "";
}

struct RecordDeleter {
    void operator()(Record* record) const
    {
        if (record == nullptr) return;
        wipeBytes(record, sizeof(Record));
        free(record);
    }
};
using RecordPtr = std::unique_ptr<Record, RecordDeleter>;

RecordPtr newRecord()
{
    return RecordPtr(static_cast<Record*>(calloc(1, sizeof(Record))));
}

uint32_t recordCrc(const Record& record)
{
    return cert_der::crc32(reinterpret_cast<const uint8_t*>(&record), offsetof(Record, crc));
}

RecordPtr loadRecord()
{
    RecordPtr record = newRecord();
    if (!record || !store.read(reinterpret_cast<uint8_t*>(record.get()), sizeof(Record))) return RecordPtr();
    if (record->magic != kMagic || record->version != kVersion || record->stage == kNone || record->stage > kVerified ||
        record->crc != recordCrc(*record) || record->requestId[kRequestIdLength] != '\0' ||
        record->key[MTLS_PRIVATE_KEY_MAX_LENGTH] != '\0' || record->cert[MTLS_CLIENT_CERT_MAX_LENGTH] != '\0') {
        return RecordPtr();
    }
    return record;
}

bool saveRecord(Record& record)
{
    record.magic = kMagic;
    record.version = kVersion;
    record.crc = recordCrc(record);
    if (store.write(reinterpret_cast<const uint8_t*>(&record), sizeof(Record))) return true;
    DEVICE_LOG_ERROR("[CERT] Cannot store the renewal record");
    return false;
}

void setError(const char* text)
{
    strncpy(rt.lastError, text, sizeof(rt.lastError) - 1);
    rt.lastError[sizeof(rt.lastError) - 1] = '\0';
    DEVICE_LOGF_WARNING("[CERT] %s\n", text);
}

void scheduleIn(uint32_t nowMs, uint32_t delayMs)
{
    rt.nextCheckMs = nowMs + delayMs;
}

// Exponential backoff with jitter after a failure.
void scheduleRetry(uint32_t nowMs)
{
    const uint32_t jitterRange = rt.retryMs / 4;
    scheduleIn(nowMs, rt.retryMs + (jitterRange > 0 ? mqtt_platform::secureRandom32() % jitterRange : 0));
    rt.retryMs = rt.retryMs >= CERT_RENEW_RETRY_MAX_MS / 2 ? CERT_RENEW_RETRY_MAX_MS : rt.retryMs * 2;
}

void scheduleNormal(uint32_t nowMs)
{
    rt.retryMs = CERT_RENEW_RETRY_MIN_MS;
    scheduleIn(nowMs, rt.intervalMs);
}

// notAfter and P-256 point of a PEM certificate.
bool inspect(const char* pem, int64_t& notAfter, uint8_t point[65])
{
    std::unique_ptr<uint8_t[]> der(new (std::nothrow) uint8_t[MTLS_CLIENT_CERT_MAX_LENGTH]);
    if (!der) return false;
    const size_t length = cert_der::pemToDer(pem, "CERTIFICATE", der.get(), MTLS_CLIENT_CERT_MAX_LENGTH);
    int64_t notBefore = 0;
    const uint8_t* q = length > 0 ? cert_der::certificateP256Point(der.get(), length) : nullptr;
    if (q == nullptr || !cert_der::certificateValidity(der.get(), length, notBefore, notAfter)) return false;
    memcpy(point, q, 65);
    return true;
}

bool scalarOf(const char* pem, uint8_t d[32])
{
    uint8_t der[MTLS_PRIVATE_KEY_MAX_LENGTH];
    const size_t length = cert_der::pemToDer(pem, "EC PRIVATE KEY", der, sizeof(der));
    const bool ok = length > 0 && cert_der::sec1PrivateScalar(der, length, d);
    wipeBytes(der, sizeof(der));
    return ok;
}

String errorCode(const String& response)
{
    JsonDocument document;
    if (deserializeJson(document, response)) return String();
    const char* code = document["error"]["code"];
    return code != nullptr ? String(code) : String();
}

// {"requestId":"..."} plus, for a new key, "publicKey" and the proof "pop".
bool buildBody(const Record& record, String& body)
{
    body = "{\"requestId\":\"";
    body += record.requestId;
    body += '"';
    if (record.rotate) {
        uint8_t digest[32];
        char hex[65];
        if (!mqtt_platform::sha256(record.publicKey, sizeof(record.publicKey), digest)) return false;
        cert_der::toHex(digest, sizeof(digest), hex);
        String message = kPopContext;
        message += '|';
        message += transport::clientId();
        message += '|';
        message += record.requestId;
        message += '|';
        message += hex;
        if (!mqtt_platform::sha256(reinterpret_cast<const uint8_t*>(message.c_str()), message.length(), digest)) return false;
        uint8_t d[32];
        if (!scalarOf(record.key, d)) return false;
        uint8_t signature[72];
        task_watchdog::reset(task_watchdog::Slot::Network);
        const size_t signatureLength = mqtt_platform::signP256Sha256Der(d, digest, signature);
        task_watchdog::reset(task_watchdog::Slot::Network);
        wipeBytes(d, sizeof(d));
        if (signatureLength == 0) return false;
        char base64[100];
        if (cert_der::base64Encode(record.publicKey, sizeof(record.publicKey), base64, sizeof(base64)) == 0) return false;
        body += ",\"publicKey\":\"";
        body += base64;
        body += '"';
        if (cert_der::base64Encode(signature, signatureLength, base64, sizeof(base64)) == 0) return false;
        body += ",\"pop\":\"";
        body += base64;
        body += '"';
    }
    body += '}';
    return true;
}

// The next MQTT connects use the staged pair.
void startTrial(const Record& record)
{
    String key;
    if (record.rotate) {
        key = record.key;
    } else if (!Memory::GetInstance()->readString(MTLS_PRIVATE_KEY_ADDRESS, MTLS_PRIVATE_KEY_MAX_LENGTH, key)) {
        setError("stored private key unreadable");
        return;
    }
    const bool loaded = transport::useStagedCredentials(String(record.cert), key);
    wipeString(key);
    if (!loaded) {
        setError("renewed certificate cannot be loaded");
        return;
    }
    rt.trialActive = true;
    rt.trialFailures = 0;
    DEVICE_LOG_INFO("[CERT] Connecting with the renewed certificate");
}

// VERIFIED record -> EEPROM (one commit), read back, then the record is cleared.
bool commit(Record& record)
{
    Memory* memory = Memory::GetInstance();
    const Memory::StringField fields[2] = {
        {MTLS_CLIENT_CERT_ADDRESS, record.cert, MTLS_CLIENT_CERT_MAX_LENGTH},
        {MTLS_PRIVATE_KEY_ADDRESS, record.key, MTLS_PRIVATE_KEY_MAX_LENGTH},
    };
    String check;
    bool ok = memory->writeStrings(fields, record.rotate ? 2 : 1) &&
              memory->readString(MTLS_CLIENT_CERT_ADDRESS, MTLS_CLIENT_CERT_MAX_LENGTH, check) && check == record.cert;
    if (ok && record.rotate) {
        ok = memory->readString(MTLS_PRIVATE_KEY_ADDRESS, MTLS_PRIVATE_KEY_MAX_LENGTH, check) && check == record.key;
    }
    wipeString(check);
    if (!ok) {
        // The record stays VERIFIED: the copy is retried at the next check / boot.
        setError("cannot write the renewed certificate to EEPROM");
        return false;
    }
    if (!store.clear()) DEVICE_LOG_WARNING("[CERT] Renewal record not cleared; it is cleared at the next boot");
    transport::stagedCredentialsCommitted();
    rt.trialActive = false;
    rt.lastError[0] = '\0';
    DEVICE_LOG_INFO("[CERT] Renewed certificate stored in EEPROM");
    return true;
}

void renew(uint32_t nowMs, RecordPtr record, const uint8_t currentPoint[65], bool rotate, bool recovery)
{
    if (!record) {
        record = newRecord();
        if (!record) {
            setError("out of memory");
            scheduleRetry(nowMs);
            return;
        }
        uint8_t random[12];
        mqtt_platform::fillSecureRandom(random, sizeof(random));
        char id[20];
        cert_der::base64Encode(random, sizeof(random), id, sizeof(id));
        for (char* c = id; *c != '\0'; ++c) {
            if (*c == '+') *c = '-';
            if (*c == '/') *c = '_';
        }
        memcpy(record->requestId, id, kRequestIdLength);
        record->requestId[kRequestIdLength] = '\0';
        record->stage = kKeyReady;
        record->rotate = rotate ? 1 : 0;
        record->recovery = recovery ? 1 : 0;
        if (rotate) {
            uint8_t d[32];
            task_watchdog::reset(task_watchdog::Slot::Network);
            const bool made = mqtt_platform::generateP256(d, record->publicKey) &&
                              cert_der::buildSec1Pem(d, record->key, sizeof(record->key)) > 0;
            task_watchdog::reset(task_watchdog::Slot::Network);
            wipeBytes(d, sizeof(d));
            if (!made) {
                setError("key generation failed");
                scheduleRetry(nowMs);
                return;
            }
        }
        // Stored BEFORE the request: after a reset the same request is replayed.
        if (!saveRecord(*record)) {
            scheduleRetry(nowMs);
            return;
        }
    }
    String body;
    if (!buildBody(*record, body)) {
        setError("cannot sign the renewal request");
        scheduleRetry(nowMs);
        return;
    }
    String response;
    const bool viaRecovery = record->recovery || recovery;
    const int status = transport::httpsRequest("POST", viaRecovery ? "/v1/self/recover" : "/v1/self/renew", body, response);
    if (status != 200) {
        const String code = errorCode(response);
        DEVICE_LOGF_WARNING("[CERT] Renewal refused: HTTP %d %s\n", status, code.c_str());
        if (status == 409 || code == "invalid_proof" || code == "rotation_required") {
            // This request can never succeed (already used, superseded, wrong
            // mode): start over with a new one at the next check.
            store.clear();
        }
        setError(status == 0 ? "renewal gateway unreachable" : viaRecovery ? "recovery refused (ticket?)" : "renewal refused");
        if (status >= 400 && status < 500 && status != 409 && status != 429) {
            rt.reportFailure = status != 401 && status != 403;
            scheduleNormal(nowMs);
        } else {
            scheduleRetry(nowMs);
        }
        return;
    }
    JsonDocument document;
    if (deserializeJson(document, response)) {
        setError("unreadable gateway answer");
        scheduleRetry(nowMs);
        return;
    }
    const char* certificate = document["certificate"];
    int64_t notAfter = 0;
    uint8_t point[65];
    if (certificate == nullptr || strlen(certificate) > MTLS_CLIENT_CERT_MAX_LENGTH || !pem::isCertificate(String(certificate)) ||
        !inspect(certificate, notAfter, point) || notAfter <= device_clock::epochOrZero()) {
        setError("invalid certificate from the gateway");
        scheduleRetry(nowMs);
        return;
    }
    if (memcmp(point, record->rotate ? record->publicKey : currentPoint, sizeof(point)) != 0) {
        setError("certificate does not match the key");
        scheduleRetry(nowMs);
        return;
    }
    strncpy(record->cert, certificate, MTLS_CLIENT_CERT_MAX_LENGTH);
    record->cert[MTLS_CLIENT_CERT_MAX_LENGTH] = '\0';
    record->stage = kCertReady;
    if (!saveRecord(*record)) {
        scheduleRetry(nowMs);
        return;
    }
    DEVICE_LOGF_INFO("[CERT] New certificate received, valid until %s\n", document["notAfter"] | "?");
    startTrial(*record);
    rt.retryMs = CERT_RENEW_RETRY_MIN_MS;
    scheduleIn(nowMs, CERT_RENEW_RETRY_MIN_MS);
}

void check(uint32_t nowMs)
{
    Memory* memory = Memory::GetInstance();
    String current;
    int64_t notAfter = 0;
    uint8_t currentPoint[65];
    if (!memory->readString(MTLS_CLIENT_CERT_ADDRESS, MTLS_CLIENT_CERT_MAX_LENGTH, current) ||
        !inspect(current.c_str(), notAfter, currentPoint)) {
        setError("stored certificate unreadable");
        scheduleNormal(nowMs);
        return;
    }
    RecordPtr record = loadRecord();
    if (record && record->stage == kVerified) {
        commit(*record);
        scheduleNormal(nowMs);
        return;
    }
    if (record && record->stage == kCertReady) {
        // Received earlier, not proven yet (fallback after refusals, or a reset).
        startTrial(*record);
        scheduleIn(nowMs, CERT_RENEW_RETRY_MIN_MS);
        return;
    }
    String response;
    if (rt.reportFailure) {
        String body = "{\"state\":\"failed\",\"error\":\"";
        body += rt.lastError;
        body += "\"}";
        if (transport::httpsRequest("POST", "/v1/self/report", body, response) == 200) rt.reportFailure = false;
    }
    const int64_t now = device_clock::epochOrZero();
    bool rotate = CERT_RENEW_ROTATE_KEY != 0;
    bool renewNow = record != nullptr;  // KEY_READY: finish the interrupted request
    if (now >= notAfter) {
        if (!CERT_RENEW_ALLOW_RECOVERY) {
            setError("certificate expired: re-provision the device");
            scheduleIn(nowMs, CERT_RENEW_RETRY_MAX_MS);
            return;
        }
        setError("certificate expired: trying recovery");
        renew(nowMs, std::move(record), currentPoint, rotate, true);
        return;
    }
    const int status = transport::httpsRequest("GET", "/v1/self/renewal", String(), response);
    if (status == 200) {
        JsonDocument document;
        if (!deserializeJson(document, response)) {
            renewNow = renewNow || document["renewNow"].as<bool>();
            if (document["rotateKey"].is<bool>()) rotate = document["rotateKey"].as<bool>();
            const long hours = document["checkIntervalHours"] | 0L;
            if (hours >= 1 && hours <= 168) rt.intervalMs = static_cast<uint32_t>(hours) * 3600000UL;
        }
    } else {
        renewNow = renewNow || now >= notAfter - CERT_RENEW_BEFORE_DAYS * kDaySeconds;
        if (!renewNow) {
            setError(status == 0 ? "renewal gateway unreachable" : "renewal status refused");
            scheduleRetry(nowMs);
            return;
        }
    }
    if (!renewNow) {
        rt.lastError[0] = '\0';
        scheduleNormal(nowMs);
        return;
    }
    renew(nowMs, std::move(record), currentPoint, rotate, false);
}

// After a reset: finish what the record says.
void resume(uint32_t nowMs)
{
    scheduleIn(nowMs, CERT_RENEW_FIRST_CHECK_MS);
    RecordPtr record = loadRecord();
    if (!record) return;
    if (record->stage == kVerified) {
        commit(*record);
    } else if (record->stage == kCertReady) {
        startTrial(*record);
    }
    // KEY_READY: replayed at the first check.
}

}  // namespace

void service(uint32_t nowMs)
{
    if (!transport::ready() || !mqtt_platform::stationConnected() || !device_clock::isValidNow()) return;
    if (!rt.booted) {
        rt.booted = true;
        resume(nowMs);
        return;
    }
    if (static_cast<int32_t>(nowMs - rt.nextCheckMs) < 0) return;
    if (rt.trialActive) {
        // Waiting for a CONNACK with the renewed certificate (network failures are not counted).
        scheduleIn(nowMs, CERT_RENEW_RETRY_MIN_MS);
        return;
    }
    check(nowMs);
}

void onConnectResult(bool ok, bool usingStaged)
{
    if (!rt.trialActive || !usingStaged) return;
    if (ok) {
        RecordPtr record = loadRecord();
        if (record && record->stage == kCertReady) {
            record->stage = kVerified;
            if (saveRecord(*record)) commit(*record);
        }
        rt.trialActive = false;
        return;
    }
    if (++rt.trialFailures < CERT_RENEW_TRIAL_FAILURES) return;
    // The record stays CERT_READY: tried again at the next check.
    rt.trialActive = false;
    rt.reportFailure = true;
    setError("broker refused the renewed certificate");
    transport::usePrimaryCredentials();
}

void discardStaged()
{
    store.clear();
    rt = Runtime();
}

#else  // !ENABLE_CERT_RENEWAL

void service(uint32_t) {}
void onConnectResult(bool, bool) {}
void discardStaged() {}

#endif

}  // namespace cert_renewal
}  // namespace mqtt

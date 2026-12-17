// LAN session: control without the broker or the Internet, without sending the
// device password on the network (docs/LanControl.md, "Phiên LAN").
//
//   POST /lan/hello  {}                         -> {"ch":"<32 hex>","ttl":30}
//   POST /lan/login  {"ch","cn":"<16..64 hex>","pf":"<64 hex>"}
//        pf = HMAC-SHA256(key = device password, "login|" + ch + "|" + cn)
//        -> {"sid":"<16 hex>","idle":600,"max":3600}
//        session key sk = HMAC-SHA256(key = device password, "session|" + ch + "|" + cn)
//   POST /lan/s      {"sid","seq":n,"data":"<command JSON as a string>","mac":"<64 hex>"}
//        mac = HMAC-SHA256(key = sk, sid + "|" + seq + "|" + data); seq strictly increasing
//        -> {"ip","data":[replies]} like POST /lan; the command needs no "pa"
//   POST /lan/logout {"sid","seq","mac"}  mac over sid + "|" + seq + "|logout"
//
// Errors: 400 bad request, 401 bad proof / MAC / unknown or expired session,
// 409 replayed seq, 429 locked ({"retry":<s>}) after kMaxFailures failures in a
// row (wrong proof, wrong MAC, wrong "pa" on /lan and /control). All state is in
// RAM: a reboot closes every session.
//
// This file is identical in DeviceIOT and DeviceIOT8266 (tools/check_shared_files.sh).

#include "define_All.h"

#if ENABLE_LAN_SESSION

#include <ArduinoJson.h>

#include "DebugInfo.h"
#include "HttpServer.h"
#include "LanSessionCore.h"
#include "NetworkMqtt.h"

namespace lan_session {
namespace {

constexpr size_t kDigestBytes = 32;
constexpr size_t kMinClientNonceHex = 16;
constexpr size_t kMaxClientNonceHex = 64;

Core core;

const char kHex[] = "0123456789abcdef";

String toHex(const uint8_t* data, size_t length)
{
    String out;
    out.reserve(length * 2);
    for (size_t i = 0; i < length; ++i) {
        out += kHex[data[i] >> 4];
        out += kHex[data[i] & 0x0F];
    }
    return out;
}

int hexValue(char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

bool fromHex(const char* text, uint8_t* out, size_t length)
{
    if (text == nullptr || strlen(text) != length * 2) return false;
    for (size_t i = 0; i < length; ++i) {
        const int high = hexValue(text[2 * i]);
        const int low = hexValue(text[2 * i + 1]);
        if (high < 0 || low < 0) return false;
        out[i] = static_cast<uint8_t>((high << 4) | low);
    }
    return true;
}

bool isHex(const char* text, size_t minLength, size_t maxLength)
{
    if (text == nullptr) return false;
    const size_t length = strlen(text);
    if (length < minLength || length > maxLength || length % 2 != 0) return false;
    for (size_t i = 0; i < length; ++i) {
        if (hexValue(text[i]) < 0) return false;
    }
    return true;
}

void sendError(int status, const char* message)
{
    http_server::sendJson(status, String("{\"error\":\"") + message + "\"}");
}

bool rejectIfLocked()
{
    const uint32_t remaining = core.lockRemainingMs(millis());
    if (remaining == 0) return false;
    http_server::sendJson(429, String("{\"error\":\"locked\",\"retry\":") + String((remaining + 999) / 1000) + "}");
    return true;
}

bool readBody(JsonDocument& request)
{
    const String body = http_server::server().arg("plain");
    if (body.length() == 0 || body.length() > LAN_REQUEST_MAX_LENGTH) {
        sendError(400, "body too large or empty");
        return false;
    }
    if (deserializeJson(request, body) || !request.is<JsonObject>()) {
        sendError(400, "invalid JSON");
        return false;
    }
    return true;
}

// Verifies "mac" = HMAC(session key, sid|seq|tail) and the sequence number.
// Answers the request itself and returns nullptr on any failure.
Session* authenticate(const JsonDocument& request, const String& tail, uint32_t now)
{
    uint8_t id[kSessionIdBytes];
    uint8_t mac[kDigestBytes];
    const char* sid = request["sid"] | "";
    const JsonVariantConst seqField = request["seq"];
    if (!fromHex(sid, id, sizeof(id)) || !seqField.is<uint32_t>() || !fromHex(request["mac"] | "", mac, sizeof(mac))) {
        sendError(400, "sid, seq and mac are required");
        return nullptr;
    }
    const uint32_t seq = seqField.as<uint32_t>();
    Session* session = core.find(id, now);
    if (session == nullptr) {
        sendError(401, "unknown or expired session");
        return nullptr;
    }
    String message = String(sid) + "|" + String(seq) + "|" + tail;
    uint8_t expected[kDigestBytes];
    if (!lanHmac(session->key, kKeyBytes, message.c_str(), message.length(), expected) ||
        !equalBytes(mac, expected, kDigestBytes)) {
        core.recordFailure(now);
        DEVICE_LOG_WARNING("[LAN] Session command with a wrong MAC");
        sendError(401, "bad mac");
        return nullptr;
    }
    if (core.acceptCommand(session, seq, now) == CommandCheck::Replay) {
        DEVICE_LOG_WARNING("[LAN] Replayed session command rejected");
        sendError(409, "replayed seq");
        return nullptr;
    }
    return session;
}

void handleHello()
{
    if (rejectIfLocked()) return;
    uint8_t challenge[kChallengeBytes];
    lanFillRandom(challenge, sizeof(challenge));
    core.issueChallenge(challenge, millis());
    http_server::sendJson(HTTP_STATUS_OK,
                          String("{\"ch\":\"") + toHex(challenge, sizeof(challenge)) + "\",\"ttl\":" +
                              String(kChallengeTtlMs / 1000) + "}");
}

void handleLogin()
{
    if (rejectIfLocked()) return;
    JsonDocument request;
    if (!readBody(request)) return;
    const char* ch = request["ch"] | "";
    const char* cn = request["cn"] | "";
    uint8_t challenge[kChallengeBytes];
    uint8_t proof[kDigestBytes];
    if (!fromHex(ch, challenge, sizeof(challenge)) || !isHex(cn, kMinClientNonceHex, kMaxClientNonceHex) ||
        !fromHex(request["pf"] | "", proof, sizeof(proof))) {
        sendError(400, "ch, cn and pf are required");
        return;
    }
    const uint32_t now = millis();
    if (!core.takeChallenge(challenge, now)) {
        sendError(401, "unknown or expired challenge");
        return;
    }
    const String suffix = String(ch) + "|" + cn;
    const String loginText = String("login|") + suffix;
    uint8_t expected[kDigestBytes];
    if (!lanPasswordHmac(loginText.c_str(), loginText.length(), expected) || !equalBytes(proof, expected, kDigestBytes)) {
        core.recordFailure(now);
        DEVICE_LOG_WARNING("[LAN] Login with a wrong proof");
        sendError(401, "bad proof");
        return;
    }
    const String sessionText = String("session|") + suffix;
    uint8_t key[kKeyBytes];
    uint8_t id[kSessionIdBytes];
    if (!lanPasswordHmac(sessionText.c_str(), sessionText.length(), key)) {
        sendError(503, "crypto unavailable");
        return;
    }
    lanFillRandom(id, sizeof(id));
    core.recordSuccess();
    core.open(id, key, now);
    memset(key, 0, sizeof(key));
    DEVICE_LOG_INFO("[LAN] Session opened");
    http_server::sendJson(HTTP_STATUS_OK, String("{\"sid\":\"") + toHex(id, sizeof(id)) + "\",\"idle\":" +
                                              String(kSessionIdleMs / 1000) + ",\"max\":" +
                                              String(kSessionMaxMs / 1000) + "}");
}

void handleSessionCommand()
{
    if (rejectIfLocked()) return;
    JsonDocument request;
    if (!readBody(request)) return;
    // "data" must be the exact command text the MAC was computed over.
    if (!request["data"].is<const char*>()) {
        sendError(400, "data must be the command JSON as a string");
        return;
    }
    const String command = request["data"].as<const char*>();
    if (command.length() == 0) {
        sendError(400, "empty command");
        return;
    }
    if (authenticate(request, command, millis()) == nullptr) return;
    const String replies = handleLanSessionCommand(command.c_str(), command.length());
    if (replies.length() <= 2) {
        sendError(422, "command rejected or unknown");
        return;
    }
    http_server::sendJson(HTTP_STATUS_OK,
                          String("{\"ip\":\"") + WiFi.localIP().toString() + "\",\"data\":" + replies + "}");
}

void handleLogout()
{
    JsonDocument request;
    if (!readBody(request)) return;
    Session* session = authenticate(request, "logout", millis());
    if (session == nullptr) return;
    core.close(session);
    http_server::sendJson(HTTP_STATUS_OK, "{\"closed\":true}");
}

void handleOptions()
{
    DeviceWebServer& server = http_server::server();
    http_server::addCommonHeaders();
    server.sendHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    server.sendHeader("Access-Control-Allow-Headers", "Content-Type");
    server.sendHeader("Access-Control-Allow-Private-Network", "true");
    server.sendHeader("Access-Control-Max-Age", "600");
    server.send(204);
}

}  // namespace

void registerRoutes(DeviceWebServer& server)
{
    const char* paths[] = {"/lan/hello", "/lan/login", "/lan/s", "/lan/logout"};
    for (const char* path : paths) {
        server.on(path, HTTP_OPTIONS, handleOptions);
    }
    server.on("/lan/hello", HTTP_POST, handleHello);
    server.on("/lan/login", HTTP_POST, handleLogin);
    server.on("/lan/s", HTTP_POST, handleSessionCommand);
    server.on("/lan/logout", HTTP_POST, handleLogout);
}

bool rejectWhenLocked()
{
    return rejectIfLocked();
}

void recordPasswordFailure()
{
    core.recordFailure(millis());
}

void recordPasswordSuccess()
{
    // A correct "pa" ends the run of failures but does not lift an active lock.
    if (!core.locked(millis())) core.recordSuccess();
}

void resetSessions()
{
    core.closeAll();
}

}  // namespace lan_session

#endif  // ENABLE_LAN_SESSION

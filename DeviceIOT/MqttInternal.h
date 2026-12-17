#pragma once

// Interfaces between the files of the MQTT module. Only these files include it:
//   NetworkMqtt.cpp       public API (NetworkMqtt.h)
//   MqttTransport.cpp      settings, TLS credentials, connect / reconnect, publish pipeline
//   MqttSecurity.cpp       hex, replay metadata, HMAC sign / verify
//   CertRenewal.cpp        certificate renewal / key rotation through the broker gateway
//   AsconSession.cpp       Ascon session key, encrypt / decrypt, key handshake
//   CommandDispatcher.cpp  MQTT callback, LAN entry (+ LAN session helpers), command password, route table
//   CommandHandlers.cpp    com 1, 2, 4, 5, 7, 8..13, 14, 17, 18
//   StatusReport.cpp       status report and short replies
//   HighSpeedCommand.cpp   com 15 (DeviceIOT only)
// Platform differences (TLS client, HMAC backend, random) are in MqttPlatform.h.
//
// DeviceIOT adds the high-speed capture command handler.

#include <Arduino.h>
#include <ArduinoJson.h>
#include <stddef.h>
#include <stdint.h>

#include "CommandResult.h"
#include "define_All.h"

namespace mqtt {

// Longest client id, user name and password accepted in the stored settings.
constexpr size_t kCredentialMaxLength = 32;
// Longest publish / subscribe topic.
constexpr size_t kTopicMaxLength = 64;

namespace transport {
// Loads settings and credentials; true when connect() may run.
bool begin();
// One connect + subscribe attempt, rate-limited by an exponential backoff.
bool connect();
// Closes the MQTT session and the TLS socket at once.
void disconnect();
bool connected();
// Services the client and detects a dead connection.
void service();
// Publishes the final wire text to the publish topic, never retained.
bool send(const String& payload);
// --- certificate renewal (CertRenewal.cpp) ---
// Settings and credentials loaded.
bool ready();
const char* clientId();
// The next connects use this renewed pair (not yet in EEPROM); false (and the
// stored pair kept) when it cannot be loaded. Closes the current session.
bool useStagedCredentials(const String& certificate, const String& privateKey);
// Back to the pair stored in EEPROM (also after it was replaced by a commit).
bool usePrimaryCredentials();
bool usingStagedCredentials();
// CertRenewal.cpp wrote the staged pair to EEPROM.
void stagedCredentialsCommitted();
// HTTPS request to the broker host's renewal gateway ("renew_port"), mutual
// TLS with the credentials in use. Closes the MQTT session first (one TLS
// session at a time). Returns the HTTP status, 0 on a network / TLS failure.
int httpsRequest(const char* method, const char* path, const String& body, String& response);
}  // namespace transport

namespace cert_renewal {
// Network task, every loop: checks the certificate when due and renews it.
void service(uint32_t nowMs);
// From transport::connect(): ok after CONNACK + subscribe; !ok only when the
// broker refused the credentials (CONNACK 4 / 5).
void onConnectResult(bool ok, bool usingStaged);
// /setup stored new credentials: a renewal in progress is abandoned.
void discardStaged();
}  // namespace cert_renewal

// Publish pipeline: Ascon encryption (when enabled), replay metadata, HMAC
// signature, then one serialisation. The broker checks replay fields and the
// signature without the Ascon key.
//
// Adds replay metadata and the signature to message and publishes it as is.
bool publishPlain(JsonDocument& message);
// Encrypts message with the Ascon session key when enabled, then publishPlain().
bool publishEncrypted(JsonDocument& message);
// Same as publishEncrypted() for a JSON object given as text.
bool publishEncryptedText(const String& json);

namespace security {
void appendHex(String& out, const uint8_t* data, size_t length);
// Decodes 2 * length hex characters; false on a non-hex character.
bool hexDecode(const char* hex, uint8_t* out, size_t length);
// Reads the HMAC key id and secret; true when message authentication is off.
bool loadCredentials();
// "timestamp" (ms) and "nonce" for the broker; no-op when replay protection is off.
bool addReplayMetadata(JsonDocument& message);
// "keyId" and "signature"; no-op when message authentication is off.
bool signMessage(JsonDocument& message);
// Checks and removes "keyId" / "signature"; true when message authentication is off.
bool verifySignature(JsonDocument& message);
}  // namespace security

namespace ascon {
constexpr bool kEnabled = ENABLE_ASCON_AEAD128 != 0;
// Rotates the session key when due and announces it to the broker; false
// while no key the server knows is available. true when Ascon is off.
bool prepareKey();
// Publishes {"rc":7,"rs":0,"ky":"<digits>"} in plaintext to the broker,
// rotating the key first when due.
bool announceKey();
// Wraps plainText as {"com":1,"value":"<hex nonce | ciphertext | tag>"}.
bool seal(const String& plainText, JsonDocument& envelope);
// Replaces an encrypted command with its plaintext JSON; only the handshake
// request may arrive unencrypted. true when Ascon is off.
bool open(JsonDocument& command);
}  // namespace ascon

// Where the replies of one command go: the broker for MQTT, the HTTP response
// for LAN control. Both encrypt like an MQTT publish when Ascon is on.
class ReplySink {
public:
    virtual bool send(JsonDocument& reply) = 0;
    virtual bool sendText(const String& json) = 0;

protected:
    ~ReplySink() = default;
};

// The sink that publishes to the broker.
ReplySink& brokerSink();

struct CommandContext {
    JsonVariantConst fields;  // The decrypted, verified command.
    long com;                 // kCommandTypeMin..kCommandTypeMax.
    ReplySink& reply;
};

using CommandHandler = void (*)(const CommandContext& context);

// Runs one command from MQTT or LAN: size limit, signature, Ascon, password,
// then the handler of its "com". Unknown com -> {"rc":com,"rs":2}.
// passwordVerified: a LAN session already proved the device password ("pa"
// is then not required).
void dispatch(const char* data, size_t length, ReplySink& reply, bool passwordVerified = false);
// PubSubClient callback.
void onMessage(char* topic, uint8_t* payload, unsigned int length);
// The stored settings changed: read the command password again on next use.
void reloadCommandPassword();

void handleControlCommand(const CommandContext& context);
void handleStatusCommand(const CommandContext& context);
void handleCountdownCommand(const CommandContext& context);
void handleOnTimerCommand(const CommandContext& context);
void handleHandshakeCommand(const CommandContext& context);
void handleScheduleCommand(const CommandContext& context);
void handleThresholdCommand(const CommandContext& context);
void handleRelayPolicyCommand(const CommandContext& context);
void handleCycleCommand(const CommandContext& context);
#if defined(ESP32)
void handleHighSpeedCommand(const CommandContext& context);
#endif
#if defined(ESP32) && SUPPORT_IR_AC
void handleIrAcCommand(const CommandContext& context);
#endif

namespace status {
// The full status report. replyTo 0 = unsolicited (no "rc" / "rs"); id > 0
// adds "id" (schedule or threshold rule).
void sendReport(ReplySink& sink, long replyTo, const CommandResult& result, long id = 0);
// The periodic device status plus "rc" / "rs".
void sendShortReply(ReplySink& sink, long replyTo, CommandStatus status);
// {"rc":replyTo,"rs":status}.
void sendResult(ReplySink& sink, long replyTo, CommandStatus status);
}  // namespace status

}  // namespace mqtt

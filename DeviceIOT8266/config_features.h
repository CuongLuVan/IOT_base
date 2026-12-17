#pragma once

// DeviceIOT8266 feature switches. Every flag is 0 or 1.

#ifndef ESP8266
#error "DeviceIOT8266 requires an ESP8266 target."
#endif

// Use the official ESP8266 Arduino core with a cooperative, RTOS-like task
// scheduler. This keeps the task structure without depending on FreeRTOS.

#define SUPPORT_RTOS 1

#if SUPPORT_RTOS
#error "Use SUPPORT_RTOS=0: DeviceIOT8266 provides cooperative tasks on the official ESP8266 Arduino core, not FreeRTOS."
#endif
// The official core: BearSSL, ESP8266WebServer, os_random(), no FreeRTOS.
#define ESP8266_NONOS_CORE (!SUPPORT_RTOS)

// LoRa stays enabled; it is owned exclusively by TaskNetwork.
#define SUPPORT_LORA 1

// ---------------------------------------------------------------------------
// MQTT security. Each switch mirrors a flag in mqttBroker/MqttBroker1885.js;
// keep both sides equal. Features the broker does not use stay 0 so they cost
// no flash, RAM or EEPROM. There is no plaintext MQTT mode: the broker
// requires TLS.
// ---------------------------------------------------------------------------

// enable_TLS_SSL: verify the broker certificate with the CA stored in EEPROM.
#define ENABLE_TLS_SSL 1
// enableTLSCertificate: the broker identifies the device by clientId and
// client-certificate fingerprint (mqtt_device_certs.json).
#define ENABLE_MTLS 1
// Automatic renewal / key rotation of the client certificate through the broker
// renewal gateway (mqttBroker/registry/renewalGateway.js, BROKER_RENEWAL_PORT),
// see CertRenewal.cpp. Needs ENABLE_MTLS. ESP8266 NON-OS core: needs a LittleFS
// partition (staging record); ESP32 / RTOS core: NVS.
#define ENABLE_CERT_RENEWAL 1
// Send mqtt_user/mqtt_pwd on CONNECT. Required when mTLS is off; with mTLS
// only needed when the broker enables enableClientID and matches the username
// in mqtt_client_ids.json.
#define ENABLE_MQTT_USER_AUTH 0
// enableAttack: add "timestamp" (ms) and "nonce" to every publish
// (mqtt_replay.json, maxSkewSeconds 300 s by default -> NTP required).
#define ENABLE_REPLAY_PROTECTION 1
// enableMessageAuthentication: sign every publish and verify every command
// with HMAC-SHA256 over the broker's canonical form (sorted keys, without
// keyId/signature).
#define ENABLE_MESSAGE_AUTHENTICATION 0
#define MESSAGE_AUTH_MAX_FIELDS 24
// enableBruteForce: the broker blocks a client after maxFailedAttempts failed
// CONNECTs within windowSeconds (mqtt_bruteforce.json); stay below that.
#define ENABLE_MQTT_CONNECT_RATE_LIMIT 0
#define MQTT_CONNECT_MAX_FAILURES 4              // = maxFailedAttempts - 1
#define MQTT_CONNECT_FAILURE_WINDOW_MS 300000UL  // = windowSeconds * 1000
// End-to-end Ascon-AEAD128 with the server; the broker only relays it.
// Encrypts every publish except the key handshake and rejects plaintext
// commands other than the handshake request.
#define ENABLE_ASCON_AEAD128 0
#define ASCON_RANDOM_DIGITS 5
#define ASCON_KEY_ROTATION_MS 86400000UL

// LAN control: POST http://<ip>/lan {"data":<MQTT command>} runs the command
// exactly like an MQTT message (same signature / Ascon checks) and answers
// {"ip":"...","data":[the replies the device would publish]}. For when the
// broker or the Internet is down. Commands still need the "pa" password
// (ENABLE_COMMAND_PASSWORD); on an untrusted LAN also enable
// ENABLE_MESSAGE_AUTHENTICATION.
#define ENABLE_LAN_CONTROL 1
// Command password: every command (MQTT, LAN, /control) must carry "pa" equal
// to the device password ("mqtt_pwd" stored at setup = web_manager's
// "mqtt_pass"). Wrong -> rejected with {"rc":<com>,"rs":6}. A device without
// a password accepts commands without "pa".
#define ENABLE_COMMAND_PASSWORD 1
// LAN session (docs/LanControl.md "Phiên LAN", LanSession.cpp): challenge /
// HMAC login with the device password, session key, increasing sequence
// numbers (no replay) and a lockout after 5 failures in a row. Works without
// the broker and never sends the password on the network.
#define ENABLE_LAN_SESSION ENABLE_LAN_CONTROL
// 1: only session commands are accepted on the LAN; the legacy POST /lan and
// /control (password "pa" in clear) answer 403. Turn on once every client
// (web_manager page) uses sessions.
#define LAN_REQUIRE_SESSION 0
#if ENABLE_LAN_SESSION && !ENABLE_LAN_CONTROL
#error "ENABLE_LAN_SESSION needs ENABLE_LAN_CONTROL."
#endif

// Identifier of the service type supported by this firmware/application.
#define DEVICE_SERVICE_ID 2

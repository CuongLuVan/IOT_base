#pragma once

// DeviceIOT (ESP32) feature switches. Every flag is 0 or 1.

#ifndef ESP32
#error "DeviceIOT requires an ESP32 target."
#endif

// The ESP32 core always runs FreeRTOS.
#define SUPPORT_RTOS 1
// ---------------------------------------------------------------------------
// Device type. One source tree builds every device: pick ONE value and the
// sensor code, pins, timing and wire format of the others are not compiled.
//   DEVICE_SERVICE_DUST             (2) ESP32 (WROOM) + PM-D4 dust sensor
//   DEVICE_SERVICE_PEOPLE_COUNTER   (3) ESP32-C3 Mini + AHT10 + VL53L0X
// ---------------------------------------------------------------------------
#define DEVICE_SERVICE_DUST 2
#define DEVICE_SERVICE_PEOPLE_COUNTER 3
// Identifier of the service type, also sent as "se" to the server.
#define DEVICE_SERVICE_ID 3

#if DEVICE_SERVICE_ID != DEVICE_SERVICE_DUST && DEVICE_SERVICE_ID != DEVICE_SERVICE_PEOPLE_COUNTER
#error "DEVICE_SERVICE_ID must be 2 (dust, PM-D4) or 3 (people counter, AHT10 + VL53L0X)."
#endif

// Device info message ("va" / "co" of getInfoDevice and the status reports).
//   1: compact form, comma lists:  "va":"5012,2750,...","co":"1,0,0,12"
//   0: named fields, temperature / humidity in real units:
//      "va":{"humi":50.12,"temp":27.5,...,"status":1},"co":{"port":1,...}
#define ENABLE_COMPRESS_JSON 1

// This build has no LoRa radio. Keep it locked off so radio code and
// its hardware pins cannot be enabled accidentally.
#define SUPPORT_LORA 0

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

// High-speed ADC / IMU / ADS8866 capture needs the HSPI + VSPI buses of the
// classic ESP32 (dust device only). The ESP32-C3 has no such buses.
#if DEVICE_SERVICE_ID == DEVICE_SERVICE_DUST
#define SUPPORT_HIGH_SPEED_CAPTURE 1
#else
#define SUPPORT_HIGH_SPEED_CAPTURE 0
#endif

// IR air conditioner (com 16, docs/IrAc.md): sends a full AC state with
// IRremoteESP8266's IRac (library >= 2.8.6) through an IR LED driver on
// IR_AC_SEND_PIN (board_pins.h). Off by default: it needs the IR hardware and
// the library installed.
#define SUPPORT_IR_AC 0

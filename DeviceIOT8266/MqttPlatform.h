#pragma once

// ESP8266 back end of the MQTT module: TLS client, HMAC-SHA256, random
// numbers and the station state. The official core (ESP8266_NONOS_CORE) uses
// BearSSL; esp8266RTOSArduCore uses mbedTLS. DeviceIOT has its own
// MqttPlatform.h with the same names.

#include <Arduino.h>
#include <WiFiClientSecure.h>
#include <memory>
#include <new>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "DebugInfo.h"
#include "PlatformCompat.h"
#include "TaskWatchdog.h"
#include "define_All.h"

#if ESP8266_NONOS_CORE
#include <LittleFS.h>
#include <bearssl/bearssl.h>
#else
#include <mbedtls/ecdsa.h>
#include <mbedtls/ecp.h>
#include <mbedtls/md.h>
#include <mbedtls/sha256.h>
#include <mbedtls/version.h>
#include <nvs.h>
#endif
#include "CertDer.h"

namespace mqtt_platform {

#if ESP8266_NONOS_CORE
using SecureClient = WiFiClientSecure;
#else
// The RTOS core's WiFiClientSecure::connect(host, port) has no TCP connect
// timeout (lwIP retries the SYN for about a minute) and setTimeout() is a
// stub. This client resolves the host, checks with a plain socket that the
// broker accepts a TCP connection within MQTT_SOCKET_TIMEOUT_SECONDS, then
// opens TLS with MQTT_TLS_HANDSHAKE_TIMEOUT_SECONDS for the handshake and the
// socket reads / writes.
class SecureClient : public WiFiClientSecure {
public:
    using WiFiClientSecure::connect;

    int connect(const char* host, uint16_t port) override
    {
        IPAddress address;
        if (!WiFi.hostByName(host, address)) {
            DEVICE_LOGF_WARNING("[MQTT] Broker host %s does not resolve\n", host);
            return 0;
        }
        task_watchdog::reset(task_watchdog::Slot::Network);
        WiFiClient probe;
        if (!probe.connect(address, port, MQTT_SOCKET_TIMEOUT_SECONDS * 1000)) {
            DEVICE_LOG_WARNING("[MQTT] Broker does not accept TCP connections");
            return 0;
        }
        probe.stop();
        task_watchdog::reset(task_watchdog::Slot::Network);
        return WiFiClientSecure::connect(host, port, MQTT_TLS_HANDSHAKE_TIMEOUT_SECONDS * 1000);
    }
};
#endif

inline uint32_t secureRandom32()
{
    return deviceSecureRandom32();
}

inline void fillSecureRandom(uint8_t* out, size_t length)
{
    for (size_t offset = 0; offset < length; offset += sizeof(uint32_t)) {
        const uint32_t value = deviceSecureRandom32();
        const size_t count = length - offset < sizeof(value) ? length - offset : sizeof(value);
        memcpy(out + offset, &value, count);
    }
}

inline bool hmacSha256(const char* key, size_t keyLength, const char* data, size_t length, uint8_t digest[32])
{
#if ESP8266_NONOS_CORE
    br_hmac_key_context keyContext;
    br_hmac_context context;
    br_hmac_key_init(&keyContext, &br_sha256_vtable, key, keyLength);
    br_hmac_init(&context, &keyContext, 0);
    br_hmac_update(&context, data, length);
    br_hmac_out(&context, digest);
    return true;
#else
    const mbedtls_md_info_t* info = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    return info != nullptr &&
           mbedtls_md_hmac(info, reinterpret_cast<const unsigned char*>(key), keyLength,
                           reinterpret_cast<const unsigned char*>(data), length, digest) == 0;
#endif
}

inline bool stationConnected()
{
    return WiFi.status() == WL_CONNECTED;
}

inline String localIp()
{
    return WiFi.localIP().toString();
}

#if ESP8266_NONOS_CORE
// BearSSL keeps only the parsed DER objects, so the PEM text is freed after
// load(). Credentials must be ECDSA P-256 (the EEPROM regions are sized for it).
class TlsCredentials {
public:
    // certificate / privateKey empty = no client certificate (mTLS off).
    bool load(const String& ca, const String& certificate, const String& privateKey)
    {
        std::unique_ptr<BearSSL::X509List> anchors(new (std::nothrow) BearSSL::X509List());
        if (!anchors || !anchors->append(ca.c_str())) {
            DEVICE_LOG_ERROR("[MQTT] CA certificate cannot be parsed");
            return false;
        }
        std::unique_ptr<BearSSL::X509List> chain;
        std::unique_ptr<BearSSL::PrivateKey> key;
        if (certificate.length() > 0) {
            chain.reset(new (std::nothrow) BearSSL::X509List());
            key.reset(new (std::nothrow) BearSSL::PrivateKey());
            if (!chain || !key || !chain->append(certificate.c_str()) || !key->parse(privateKey.c_str()) ||
                !key->isEC()) {
                DEVICE_LOG_ERROR("[MQTT] Client certificate/key must be ECDSA P-256 PEM");
                return false;
            }
        }
        trustAnchors_ = std::move(anchors);
        clientChain_ = std::move(chain);
        clientKey_ = std::move(key);
        return true;
    }

    // Closes any previous socket and prepares the client for a fresh connect.
    void apply(SecureClient& client)
    {
        client.stop();
        client.setBufferSizes(TLS_RX_BUFFER_SIZE, TLS_TX_BUFFER_SIZE);
        client.setTrustAnchors(trustAnchors_.get());
        if (clientChain_ && clientKey_) {
            client.setClientECCert(clientChain_.get(), clientKey_.get(), BR_KEYTYPE_KEYX | BR_KEYTYPE_SIGN,
                                   BR_KEYTYPE_EC);
        }
        // BearSSL bounds the handshake and every read with the stream timeout.
        client.setTimeout(MQTT_TLS_HANDSHAKE_TIMEOUT_SECONDS * 1000UL);
    }

private:
    std::unique_ptr<BearSSL::X509List> trustAnchors_;
    std::unique_ptr<BearSSL::X509List> clientChain_;
    std::unique_ptr<BearSSL::PrivateKey> clientKey_;
};
#else
// The mbedTLS client keeps pointers to the PEM text, so it stays in RAM.
class TlsCredentials {
public:
    // certificate / privateKey empty = no client certificate (mTLS off).
    bool load(const String& ca, const String& certificate, const String& privateKey)
    {
        ca_ = ca;
        certificate_ = certificate;
        privateKey_ = privateKey;
        return ca_.length() == ca.length() && certificate_.length() == certificate.length() &&
               privateKey_.length() == privateKey.length();
    }

    // Closes any previous socket and prepares the client for a fresh connect.
    void apply(SecureClient& client)
    {
        client.stop();
        client.setCACert(ca_.c_str());
        if (certificate_.length() > 0) {
            client.setCertificate(certificate_.c_str());
            client.setPrivateKey(privateKey_.c_str());
        }
        client.setHandshakeTimeout(MQTT_TLS_HANDSHAKE_TIMEOUT_SECONDS);
    }

private:
    String ca_;
    String certificate_;
    String privateKey_;
};
#endif

// ---- certificate renewal (CertRenewal.cpp) ---------------------------------
// TLS identity only: the HMAC message key and the Ascon keys are not touched.
// BearSSL P-256 (m15: smallest code). Key generation and signing take about a
// second on the ESP8266: the software watchdog is fed around them.
#if ESP8266_NONOS_CORE

inline bool sha256(const uint8_t* data, size_t length, uint8_t digest[32])
{
    br_sha256_context context;
    br_sha256_init(&context);
    br_sha256_update(&context, data, length);
    br_sha256_out(&context, digest);
    return true;
}

inline bool generateP256(uint8_t d[32], uint8_t q[65])
{
    uint8_t seed[32];
    fillSecureRandom(seed, sizeof(seed));
    br_hmac_drbg_context rng;
    br_hmac_drbg_init(&rng, &br_sha256_vtable, seed, sizeof(seed));
    memset(seed, 0, sizeof(seed));
    uint8_t secret[BR_EC_KBUF_PRIV_MAX_SIZE];
    uint8_t point[BR_EC_KBUF_PUB_MAX_SIZE];
    br_ec_private_key sk;
    br_ec_public_key pk;
    ESP.wdtFeed();
    const bool ok = br_ec_keygen(&rng.vtable, &br_ec_p256_m15, &sk, secret, BR_EC_secp256r1) == 32 &&
                    br_ec_compute_pub(&br_ec_p256_m15, &pk, point, &sk) == 65;
    ESP.wdtFeed();
    if (ok) {
        memcpy(d, sk.x, 32);
        memcpy(q, pk.q, 65);
    }
    memset(secret, 0, sizeof(secret));
    memset(&rng, 0, sizeof(rng));
    return ok;
}

inline size_t signP256Sha256Der(const uint8_t d[32], const uint8_t hash[32], uint8_t signature[72])
{
    br_ec_private_key sk;
    sk.curve = BR_EC_secp256r1;
    sk.x = const_cast<unsigned char*>(d);
    sk.xlen = 32;
    ESP.wdtFeed();
    // Deterministic (RFC 6979) DER signature.
    const size_t length = br_ecdsa_i15_sign_asn1(&br_ec_p256_m15, &br_sha256_vtable, hash, &sk, signature);
    ESP.wdtFeed();
    return length;
}

// Staging record in LittleFS (needs a filesystem partition, e.g. "FS: 64KB"):
// written to a temporary file, then renamed over the record (littlefs rename
// is atomic), so a reset keeps either the old or the new record.
class StageStore {
public:
    bool read(uint8_t* data, size_t size)
    {
        if (!mounted()) return false;
        File file = LittleFS.open(kPath, "r");
        if (!file) return false;
        const size_t length = file.read(data, size);
        const bool exact = length == size && file.size() == size;
        file.close();
        return exact;
    }
    bool write(const uint8_t* data, size_t size)
    {
        if (!mounted()) return false;
        File file = LittleFS.open(kTempPath, "w");
        if (!file) return false;
        const size_t written = file.write(data, size);
        file.flush();
        file.close();
        return written == size && LittleFS.rename(kTempPath, kPath);
    }
    bool clear()
    {
        if (!mounted()) return false;
        return !LittleFS.exists(kPath) || LittleFS.remove(kPath);
    }

private:
    static bool mounted()
    {
        static int8_t state = -1;
        if (state < 0) {
            state = LittleFS.begin() ? 1 : 0;
            if (!state) DEVICE_LOG_ERROR("[CERT] LittleFS not available: certificate renewal is disabled (set a FS size)");
        }
        return state == 1;
    }
    static constexpr const char* kPath = "/certstage.bin";
    static constexpr const char* kTempPath = "/certstage.tmp";
};

#else  // esp8266RTOSArduCore: mbedTLS + NVS, like DeviceIOT

inline int mbedtlsRandom(void*, unsigned char* out, size_t length)
{
    fillSecureRandom(out, length);
    return 0;
}

inline bool sha256(const uint8_t* data, size_t length, uint8_t digest[32])
{
#if MBEDTLS_VERSION_MAJOR >= 3
    return mbedtls_sha256(data, length, digest, 0) == 0;
#else
    return mbedtls_sha256_ret(data, length, digest, 0) == 0;
#endif
}

inline bool generateP256(uint8_t d[32], uint8_t q[65])
{
    mbedtls_ecp_group group;
    mbedtls_mpi secret;
    mbedtls_ecp_point point;
    mbedtls_ecp_group_init(&group);
    mbedtls_mpi_init(&secret);
    mbedtls_ecp_point_init(&point);
    size_t written = 0;
    const bool ok = mbedtls_ecp_group_load(&group, MBEDTLS_ECP_DP_SECP256R1) == 0 &&
                    mbedtls_ecp_gen_keypair(&group, &secret, &point, mbedtlsRandom, nullptr) == 0 &&
                    mbedtls_mpi_write_binary(&secret, d, 32) == 0 &&
                    mbedtls_ecp_point_write_binary(&group, &point, MBEDTLS_ECP_PF_UNCOMPRESSED, &written, q, 65) == 0 &&
                    written == 65;
    mbedtls_ecp_point_free(&point);
    mbedtls_mpi_free(&secret);
    mbedtls_ecp_group_free(&group);
    return ok;
}

inline size_t signP256Sha256Der(const uint8_t d[32], const uint8_t hash[32], uint8_t signature[72])
{
    mbedtls_ecp_group group;
    mbedtls_mpi secret, r, s;
    mbedtls_ecp_group_init(&group);
    mbedtls_mpi_init(&secret);
    mbedtls_mpi_init(&r);
    mbedtls_mpi_init(&s);
    uint8_t rb[32];
    uint8_t sb[32];
    size_t length = 0;
    if (mbedtls_ecp_group_load(&group, MBEDTLS_ECP_DP_SECP256R1) == 0 && mbedtls_mpi_read_binary(&secret, d, 32) == 0 &&
        mbedtls_ecdsa_sign(&group, &r, &s, &secret, hash, 32, mbedtlsRandom, nullptr) == 0 &&
        mbedtls_mpi_write_binary(&r, rb, 32) == 0 && mbedtls_mpi_write_binary(&s, sb, 32) == 0) {
        length = cert_der::ecdsaRawToDer(rb, sb, signature);
    }
    mbedtls_mpi_free(&s);
    mbedtls_mpi_free(&r);
    mbedtls_mpi_free(&secret);
    mbedtls_ecp_group_free(&group);
    return length;
}

class StageStore {
public:
    bool read(uint8_t* data, size_t size)
    {
        nvs_handle handle;
        if (nvs_open(kNamespace, NVS_READONLY, &handle) != ESP_OK) return false;
        size_t length = size;
        const esp_err_t result = nvs_get_blob(handle, kKey, data, &length);
        nvs_close(handle);
        return result == ESP_OK && length == size;
    }
    bool write(const uint8_t* data, size_t size)
    {
        nvs_handle handle;
        if (nvs_open(kNamespace, NVS_READWRITE, &handle) != ESP_OK) return false;
        const bool ok = nvs_set_blob(handle, kKey, data, size) == ESP_OK && nvs_commit(handle) == ESP_OK;
        nvs_close(handle);
        return ok;
    }
    bool clear()
    {
        nvs_handle handle;
        if (nvs_open(kNamespace, NVS_READWRITE, &handle) != ESP_OK) return false;
        const esp_err_t erased = nvs_erase_key(handle, kKey);
        const bool ok = (erased == ESP_OK || erased == ESP_ERR_NVS_NOT_FOUND) && nvs_commit(handle) == ESP_OK;
        nvs_close(handle);
        return ok;
    }

private:
    static constexpr const char* kNamespace = "certstage";
    static constexpr const char* kKey = "rec";
};

#endif

}  // namespace mqtt_platform

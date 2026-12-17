#pragma once

// ESP32 back end of the MQTT module: TLS client (mbedTLS), HMAC-SHA256,
// hardware random numbers and the station state. DeviceIOT8266 has its own
// MqttPlatform.h with the same names.

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <esp_random.h>
#include <mbedtls/ecdsa.h>
#include <mbedtls/ecp.h>
#include <mbedtls/md.h>
#include <mbedtls/sha256.h>
#include <mbedtls/version.h>
#include <nvs.h>
#include <stddef.h>
#include <stdint.h>

#include "CertDer.h"
#include "define_All.h"

namespace mqtt_platform {

using SecureClient = WiFiClientSecure;

inline uint32_t secureRandom32()
{
    return esp_random();
}

inline void fillSecureRandom(uint8_t* out, size_t length)
{
    esp_fill_random(out, length);
}

inline bool hmacSha256(const char* key, size_t keyLength, const char* data, size_t length, uint8_t digest[32])
{
    const mbedtls_md_info_t* info = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    return info != nullptr &&
           mbedtls_md_hmac(info, reinterpret_cast<const unsigned char*>(key), keyLength,
                           reinterpret_cast<const unsigned char*>(data), length, digest) == 0;
}

inline bool stationConnected()
{
    return WiFi.status() == WL_CONNECTED;
}

inline String localIp()
{
    return WiFi.localIP().toString();
}

// PEM credentials for the TLS client. mbedTLS keeps pointers to the text, so
// the strings live here as long as the client uses them.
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
        // NetworkClient's own timeout: TCP connect and every TLS read / write
        // (default 30 s). setTimeout() only sets the Stream timeout.
        client.setConnectionTimeout(MQTT_SOCKET_TIMEOUT_SECONDS * 1000UL);
        client.setTimeout(MQTT_SOCKET_TIMEOUT_SECONDS * 1000UL);
    }

private:
    String ca_;
    String certificate_;
    String privateKey_;
};

// ---- certificate renewal (CertRenewal.cpp) ---------------------------------
// TLS identity only: the HMAC message key and the Ascon keys are not touched.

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

// New P-256 key: private scalar d (32 B, big-endian) and public point q (04 || X || Y).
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
    mbedtls_mpi_free(&secret);  // zeroizes
    mbedtls_ecp_group_free(&group);
    return ok;
}

// ECDSA-SHA256 signature of hash with d, DER encoded (at most 72 B); 0 on failure.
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

// Staging record of a renewal in progress (new key, then new certificate).
// NVS writes are atomic: a reset during write() keeps the previous record.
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

}  // namespace mqtt_platform

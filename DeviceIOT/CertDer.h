#pragma once

// Minimal DER / PEM helpers for the certificate renewal (CertRenewal.cpp):
// base64, X.509 validity and P-256 public key, SEC1 private key, ECDSA
// signature encoding, CRC-32. Pure C++ without Arduino, so the host tests
// (tests/core_logic_test.cpp) cover it. Only what an ECDSA P-256 client
// certificate of mqttBroker / PkiService contains is supported.
//
// This file is identical in DeviceIOT and DeviceIOT8266 (tools/check_shared_files.sh).

#include <stddef.h>
#include <stdint.h>
#include <string.h>

namespace cert_der {

// ---- base64 -----------------------------------------------------------------
inline int base64Value(char c)
{
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+' || c == '-') return 62;
    if (c == '/' || c == '_') return 63;
    return -1;
}

// Decodes base64 (standard or URL alphabet); whitespace is skipped, '=' or the
// end of input stops. Returns the number of bytes, 0 on an invalid character
// or when out is too small.
inline size_t base64Decode(const char* in, size_t inLength, uint8_t* out, size_t outMax)
{
    uint32_t buffer = 0;
    int bits = 0;
    size_t n = 0;
    for (size_t i = 0; i < inLength; ++i) {
        const char c = in[i];
        if (c == '=') break;
        if (c == '\r' || c == '\n' || c == ' ' || c == '\t') continue;
        const int v = base64Value(c);
        if (v < 0) return 0;
        buffer = (buffer << 6) | static_cast<uint32_t>(v);
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            if (n >= outMax) return 0;
            out[n++] = static_cast<uint8_t>((buffer >> bits) & 0xFF);
        }
    }
    return n;
}

// Standard base64 with padding, NUL-terminated. Returns the length without the
// NUL, 0 when out is too small.
inline size_t base64Encode(const uint8_t* in, size_t length, char* out, size_t outMax)
{
    static const char kAlphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const size_t need = ((length + 2) / 3) * 4;
    if (outMax < need + 1) return 0;
    size_t o = 0;
    for (size_t i = 0; i < length; i += 3) {
        const uint32_t a = in[i];
        const uint32_t b = i + 1 < length ? in[i + 1] : 0;
        const uint32_t c = i + 2 < length ? in[i + 2] : 0;
        const uint32_t v = (a << 16) | (b << 8) | c;
        out[o++] = kAlphabet[(v >> 18) & 63];
        out[o++] = kAlphabet[(v >> 12) & 63];
        out[o++] = i + 1 < length ? kAlphabet[(v >> 6) & 63] : '=';
        out[o++] = i + 2 < length ? kAlphabet[v & 63] : '=';
    }
    out[o] = '\0';
    return o;
}

// Body of the first "-----BEGIN <label>-----" block, decoded. 0 when absent.
inline size_t pemToDer(const char* pem, const char* label, uint8_t* out, size_t outMax)
{
    char begin[48];
    char end[48];
    const size_t labelLength = strlen(label);
    if (labelLength > 30) return 0;
    memcpy(begin, "-----BEGIN ", 11);
    memcpy(begin + 11, label, labelLength);
    memcpy(begin + 11 + labelLength, "-----", 6);
    memcpy(end, "-----END ", 9);
    memcpy(end + 9, label, labelLength);
    memcpy(end + 9 + labelLength, "-----", 6);
    const char* start = strstr(pem, begin);
    if (start == nullptr) return 0;
    start += strlen(begin);
    const char* stop = strstr(start, end);
    if (stop == nullptr) return 0;
    return base64Decode(start, static_cast<size_t>(stop - start), out, outMax);
}

// ---- DER --------------------------------------------------------------------
struct Tlv {
    uint8_t tag;
    size_t start;  // first content byte
    size_t length;
    size_t end;    // one past the content
};

inline bool readTlv(const uint8_t* der, size_t size, size_t offset, Tlv& tlv)
{
    if (offset + 2 > size) return false;
    tlv.tag = der[offset];
    size_t length = der[offset + 1];
    size_t header = 2;
    if (length & 0x80) {
        const size_t count = length & 0x7F;
        if (count < 1 || count > 2 || offset + 2 + count > size) return false;
        length = 0;
        for (size_t i = 0; i < count; ++i) length = (length << 8) | der[offset + 2 + i];
        header += count;
    }
    tlv.start = offset + header;
    tlv.length = length;
    tlv.end = tlv.start + length;
    return tlv.end <= size;
}

// Days since 1970-01-01 of a proleptic Gregorian date (H. Hinnant).
inline int64_t daysFromCivil(int64_t y, unsigned m, unsigned d)
{
    y -= m <= 2;
    const int64_t era = (y >= 0 ? y : y - 399) / 400;
    const unsigned yoe = static_cast<unsigned>(y - era * 400);
    const unsigned doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
    const unsigned doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    return era * 146097 + static_cast<int64_t>(doe) - 719468;
}

inline bool digits(const uint8_t* p, size_t count, int& value)
{
    value = 0;
    for (size_t i = 0; i < count; ++i) {
        if (p[i] < '0' || p[i] > '9') return false;
        value = value * 10 + (p[i] - '0');
    }
    return true;
}

// UTCTime (0x17) "YYMMDDHHMMSSZ" or GeneralizedTime (0x18) "YYYYMMDDHHMMSSZ" -> epoch seconds.
inline bool parseTime(const uint8_t* p, size_t length, uint8_t tag, int64_t& epoch)
{
    int year = 0;
    size_t i = 0;
    if (tag == 0x17 && length == 13) {
        if (!digits(p, 2, year)) return false;
        year += year < 50 ? 2000 : 1900;
        i = 2;
    } else if (tag == 0x18 && length == 15) {
        if (!digits(p, 4, year)) return false;
        i = 4;
    } else {
        return false;
    }
    int mo, d, h, mi, s;
    if (!digits(p + i, 2, mo) || !digits(p + i + 2, 2, d) || !digits(p + i + 4, 2, h) || !digits(p + i + 6, 2, mi) ||
        !digits(p + i + 8, 2, s) || p[i + 10] != 'Z' || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 ||
        s > 60) {
        return false;
    }
    epoch = daysFromCivil(year, static_cast<unsigned>(mo), static_cast<unsigned>(d)) * 86400 + h * 3600 + mi * 60 + s;
    return true;
}

// Offsets of the TBSCertificate fields used here.
struct CertFields {
    Tlv validity;
    Tlv spki;
};

inline bool certificateFields(const uint8_t* der, size_t size, CertFields& f)
{
    Tlv outer, tbs, t;
    if (!readTlv(der, size, 0, outer) || outer.tag != 0x30) return false;
    if (!readTlv(der, size, outer.start, tbs) || tbs.tag != 0x30) return false;
    size_t p = tbs.start;
    if (!readTlv(der, size, p, t)) return false;
    if (t.tag == 0xA0) {  // [0] version
        p = t.end;
        if (!readTlv(der, size, p, t)) return false;
    }
    if (t.tag != 0x02) return false;  // serialNumber
    p = t.end;
    if (!readTlv(der, size, p, t) || t.tag != 0x30) return false;  // signature algorithm
    p = t.end;
    if (!readTlv(der, size, p, t) || t.tag != 0x30) return false;  // issuer
    p = t.end;
    if (!readTlv(der, size, p, f.validity) || f.validity.tag != 0x30) return false;
    p = f.validity.end;
    if (!readTlv(der, size, p, t) || t.tag != 0x30) return false;  // subject
    p = t.end;
    return readTlv(der, size, p, f.spki) && f.spki.tag == 0x30 && f.spki.end <= tbs.end;
}

inline bool certificateValidity(const uint8_t* der, size_t size, int64_t& notBefore, int64_t& notAfter)
{
    CertFields f;
    Tlv nb, na;
    return certificateFields(der, size, f) && readTlv(der, size, f.validity.start, nb) &&
           readTlv(der, size, nb.end, na) && na.end <= f.validity.end &&
           parseTime(der + nb.start, nb.length, nb.tag, notBefore) &&
           parseTime(der + na.start, na.length, na.tag, notAfter);
}

// The 65-byte uncompressed point (04 || X || Y) of a P-256 certificate, or nullptr.
inline const uint8_t* certificateP256Point(const uint8_t* der, size_t size)
{
    CertFields f;
    Tlv alg, bits;
    if (!certificateFields(der, size, f) || !readTlv(der, size, f.spki.start, alg) || alg.tag != 0x30) return nullptr;
    if (!readTlv(der, size, alg.end, bits) || bits.tag != 0x03 || bits.length != 66) return nullptr;
    if (der[bits.start] != 0x00 || der[bits.start + 1] != 0x04) return nullptr;
    return der + bits.start + 1;
}

// SEC1 ECPrivateKey { INTEGER 1, OCTET STRING d, ... }: copies the 32-byte scalar.
inline bool sec1PrivateScalar(const uint8_t* der, size_t size, uint8_t d[32])
{
    Tlv outer, version, key;
    if (!readTlv(der, size, 0, outer) || outer.tag != 0x30) return false;
    if (!readTlv(der, size, outer.start, version) || version.tag != 0x02 || version.length != 1 || der[version.start] != 1) {
        return false;
    }
    if (!readTlv(der, size, version.end, key) || key.tag != 0x04 || key.length != 32) return false;
    memcpy(d, der + key.start, 32);
    return true;
}

// SEC1 ECPrivateKey without the public key (same bytes as `openssl ec -no_public`):
// 30 31 02 01 01 04 20 <d> a0 0a 06 08 2a 86 48 ce 3d 03 01 07
constexpr size_t kSec1Length = 51;

inline void buildSec1(const uint8_t d[32], uint8_t out[kSec1Length])
{
    static const uint8_t kHead[] = {0x30, 0x31, 0x02, 0x01, 0x01, 0x04, 0x20};
    static const uint8_t kTail[] = {0xA0, 0x0A, 0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07};
    memcpy(out, kHead, sizeof(kHead));
    memcpy(out + sizeof(kHead), d, 32);
    memcpy(out + sizeof(kHead) + 32, kTail, sizeof(kTail));
}

// "-----BEGIN EC PRIVATE KEY-----\n" + 68 base64 chars wrapped at 64 +
// "\n-----END EC PRIVATE KEY-----\n": 129 B, byte-identical to the key
// packages/mqtt-credentials toEspDeviceKey() writes.
inline size_t buildSec1Pem(const uint8_t d[32], char* out, size_t outMax)
{
    static const char kBegin[] = "-----BEGIN EC PRIVATE KEY-----\n";
    static const char kEnd[] = "\n-----END EC PRIVATE KEY-----\n";
    uint8_t der[kSec1Length];
    buildSec1(d, der);
    char body[72];
    const size_t bodyLength = base64Encode(der, sizeof(der), body, sizeof(body));
    memset(der, 0, sizeof(der));
    const size_t lines = (bodyLength + 63) / 64;
    const size_t total = sizeof(kBegin) - 1 + bodyLength + (lines - 1) + sizeof(kEnd) - 1;
    if (bodyLength == 0 || outMax < total + 1) {
        memset(body, 0, sizeof(body));
        return 0;
    }
    size_t o = sizeof(kBegin) - 1;
    memcpy(out, kBegin, o);
    for (size_t i = 0; i < bodyLength; i += 64) {
        if (i > 0) out[o++] = '\n';
        const size_t chunk = bodyLength - i < 64 ? bodyLength - i : 64;
        memcpy(out + o, body + i, chunk);
        o += chunk;
    }
    memcpy(out + o, kEnd, sizeof(kEnd));  // with '\0'
    memset(body, 0, sizeof(body));
    return total;
}

// One INTEGER of a DER ECDSA signature from a 32-byte big-endian value.
inline size_t derInteger(const uint8_t v[32], uint8_t* out)
{
    size_t skip = 0;
    while (skip < 31 && v[skip] == 0) ++skip;
    const bool pad = (v[skip] & 0x80) != 0;
    const size_t length = 32 - skip + (pad ? 1 : 0);
    out[0] = 0x02;
    out[1] = static_cast<uint8_t>(length);
    size_t o = 2;
    if (pad) out[o++] = 0;
    memcpy(out + o, v + skip, 32 - skip);
    return 2 + length;
}

// SEQUENCE { INTEGER r, INTEGER s } (at most 72 bytes).
inline size_t ecdsaRawToDer(const uint8_t r[32], const uint8_t s[32], uint8_t out[72])
{
    uint8_t body[70];
    size_t n = derInteger(r, body);
    n += derInteger(s, body + n);
    out[0] = 0x30;
    out[1] = static_cast<uint8_t>(n);
    memcpy(out + 2, body, n);
    return n + 2;
}

inline uint32_t crc32(const uint8_t* data, size_t length)
{
    uint32_t crc = 0xFFFFFFFFu;
    for (size_t i = 0; i < length; ++i) {
        crc ^= data[i];
        for (int k = 0; k < 8; ++k) crc = (crc >> 1) ^ (0xEDB88320u & (0u - (crc & 1u)));
    }
    return ~crc;
}

inline void toHex(const uint8_t* in, size_t length, char* out)
{
    static const char kDigits[] = "0123456789abcdef";
    for (size_t i = 0; i < length; ++i) {
        out[2 * i] = kDigits[in[i] >> 4];
        out[2 * i + 1] = kDigits[in[i] & 15];
    }
    out[2 * length] = '\0';
}

}  // namespace cert_der

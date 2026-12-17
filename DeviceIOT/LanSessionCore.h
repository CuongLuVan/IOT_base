#pragma once

// LAN session bookkeeping without the broker (docs/LanControl.md, "Phiên LAN"):
// one-use login challenges, up to kMaxSessions sessions with a strictly
// increasing command sequence (replay protection), idle / absolute expiry and
// a lockout after repeated authentication failures. Pure logic: no crypto, no
// Arduino; times are millis() values (uint32_t wrap-around safe). The HTTP
// side (LanSession.cpp) does HMAC and randomness.
//
// This file is identical in DeviceIOT and DeviceIOT8266 (tools/check_shared_files.sh).

#include <stddef.h>
#include <stdint.h>
#include <string.h>

namespace lan_session {

constexpr size_t kChallengeBytes = 16;
constexpr size_t kSessionIdBytes = 8;
constexpr size_t kKeyBytes = 32;
constexpr uint8_t kMaxChallenges = 4;
constexpr uint8_t kMaxSessions = 2;
constexpr uint32_t kChallengeTtlMs = 30000UL;
constexpr uint32_t kSessionIdleMs = 600000UL;     // 10 min without a command
constexpr uint32_t kSessionMaxMs = 3600000UL;     // 1 h after login
constexpr uint8_t kMaxFailures = 5;               // failures in a row before a lock
constexpr uint32_t kLockBaseMs = 60000UL;         // first lock; doubles per lock
constexpr uint32_t kLockMaxMs = 900000UL;         // 15 min cap

struct Challenge {
    uint8_t value[kChallengeBytes];
    uint32_t issuedMs;
    bool valid;
};

struct Session {
    uint8_t id[kSessionIdBytes];
    uint8_t key[kKeyBytes];
    uint32_t createdMs;
    uint32_t lastMs;
    uint32_t lastSeq;
    bool active;
};

enum class CommandCheck : uint8_t { Ok, UnknownSession, Replay };

// Constant time over the whole length.
inline bool equalBytes(const uint8_t* a, const uint8_t* b, size_t length)
{
    uint8_t difference = 0;
    for (size_t i = 0; i < length; ++i) {
        difference |= static_cast<uint8_t>(a[i] ^ b[i]);
    }
    return difference == 0;
}

class Core {
public:
    // ---- lockout ----
    bool locked(uint32_t now) const
    {
        return lockUntilSet_ && static_cast<int32_t>(lockUntil_ - now) > 0;
    }

    uint32_t lockRemainingMs(uint32_t now) const
    {
        return locked(now) ? lockUntil_ - now : 0;
    }

    void recordFailure(uint32_t now)
    {
        if (++failures_ < kMaxFailures) {
            return;
        }
        failures_ = 0;
        uint32_t length = kLockBaseMs;
        for (uint8_t i = 0; i < locks_ && length < kLockMaxMs; ++i) {
            length *= 2;
        }
        if (length > kLockMaxMs) {
            length = kLockMaxMs;
        }
        if (locks_ < 8) {
            ++locks_;
        }
        lockUntil_ = now + length;
        lockUntilSet_ = true;
    }

    void recordSuccess()
    {
        failures_ = 0;
        locks_ = 0;
        lockUntilSet_ = false;
    }

    uint8_t failures() const { return failures_; }

    // ---- challenges ----
    // Stores random (kChallengeBytes) as a new challenge, replacing the oldest.
    void issueChallenge(const uint8_t* random, uint32_t now)
    {
        uint8_t slot = 0;
        for (uint8_t i = 0; i < kMaxChallenges; ++i) {
            if (!challenges_[i].valid) {
                slot = i;
                break;
            }
            if (static_cast<int32_t>(challenges_[i].issuedMs - challenges_[slot].issuedMs) < 0) {
                slot = i;
            }
        }
        memcpy(challenges_[slot].value, random, kChallengeBytes);
        challenges_[slot].issuedMs = now;
        challenges_[slot].valid = true;
    }

    // true once per issued, unexpired challenge (it is consumed either way).
    bool takeChallenge(const uint8_t* value, uint32_t now)
    {
        for (Challenge& c : challenges_) {
            if (c.valid && equalBytes(c.value, value, kChallengeBytes)) {
                c.valid = false;
                return now - c.issuedMs <= kChallengeTtlMs;
            }
        }
        return false;
    }

    // ---- sessions ----
    // Opens a session; when every slot is busy the least recently used one is closed.
    Session& open(const uint8_t* id, const uint8_t* key, uint32_t now)
    {
        expire(now);
        uint8_t slot = 0;
        bool found = false;
        for (uint8_t i = 0; i < kMaxSessions; ++i) {
            if (!sessions_[i].active) {
                slot = i;
                found = true;
                break;
            }
        }
        if (!found) {
            for (uint8_t i = 1; i < kMaxSessions; ++i) {
                if (static_cast<int32_t>(sessions_[i].lastMs - sessions_[slot].lastMs) < 0) {
                    slot = i;
                }
            }
        }
        Session& s = sessions_[slot];
        memcpy(s.id, id, kSessionIdBytes);
        memcpy(s.key, key, kKeyBytes);
        s.createdMs = now;
        s.lastMs = now;
        s.lastSeq = 0;
        s.active = true;
        return s;
    }

    Session* find(const uint8_t* id, uint32_t now)
    {
        expire(now);
        for (Session& s : sessions_) {
            if (s.active && equalBytes(s.id, id, kSessionIdBytes)) {
                return &s;
            }
        }
        return nullptr;
    }

    // Call after the MAC of the command was verified with session->key.
    CommandCheck acceptCommand(Session* session, uint32_t seq, uint32_t now)
    {
        if (session == nullptr || !session->active) {
            return CommandCheck::UnknownSession;
        }
        if (seq <= session->lastSeq) {
            return CommandCheck::Replay;
        }
        session->lastSeq = seq;
        session->lastMs = now;
        return CommandCheck::Ok;
    }

    void close(Session* session)
    {
        if (session != nullptr) {
            memset(session, 0, sizeof(*session));
        }
    }

    uint8_t activeSessions(uint32_t now)
    {
        expire(now);
        uint8_t count = 0;
        for (const Session& s : sessions_) {
            count += s.active ? 1 : 0;
        }
        return count;
    }

    // The device password changed: every session key is derived from the old one.
    void closeAll()
    {
        memset(sessions_, 0, sizeof(sessions_));
        memset(challenges_, 0, sizeof(challenges_));
    }

private:
    void expire(uint32_t now)
    {
        for (Session& s : sessions_) {
            if (s.active && (now - s.lastMs > kSessionIdleMs || now - s.createdMs > kSessionMaxMs)) {
                memset(&s, 0, sizeof(s));
            }
        }
    }

    Challenge challenges_[kMaxChallenges] = {};
    Session sessions_[kMaxSessions] = {};
    uint32_t lockUntil_ = 0;
    bool lockUntilSet_ = false;
    uint8_t failures_ = 0;
    uint8_t locks_ = 0;
};

}  // namespace lan_session

#pragma once

// Advanced relay behaviour (docs/Relay.md). Pure logic, host-testable:
//   - interlock: groups of ports that must never be ON together (motor
//     up/down, star/delta...). The port turned ON last wins; optional dead
//     time: the other port goes OFF at once, the new one ON after deadMs;
//   - power-on state: after a power loss the outputs start OFF (default), ON
//     for a fixed mask, or restored to the last state;
//   - cycle timers: repeat ON for onSeconds then OFF for offSeconds on a port
//     mask, forever (pump / ventilation duty cycles).
//
// EEPROM record (reuses the never-read legacy schedule region, 115..227):
//   [0]'R' [1]'P' [2]version [3..6]interlock groups [7..8]deadMs LE
//   [9]powerMode [10]powerMask [11]lastState
//   [12..31] 2 cycles x 10 B: mask onSeconds(LE32) offSeconds(LE32) flags(bit0 enabled)
//   [32]crc8 of [0..31]
// Old bytes in that region never match the magic + CRC, so they read as the defaults.
//
// This file is identical in DeviceIOT and DeviceIOT8266 (tools/check_shared_files.sh).

#include <stddef.h>
#include <stdint.h>
#include <string.h>

namespace relay_policy {

constexpr uint8_t kGroupCount = 4;
constexpr uint8_t kCycleCount = 2;
constexpr uint16_t kMaxDeadMs = 10000;
constexpr uint32_t kMaxCycleSeconds = 86400;
constexpr uint8_t kVersion = 1;
constexpr size_t kRecordSize = 33;

enum class PowerMode : uint8_t { Off = 0, On = 1, Restore = 2 };

struct Cycle {
    uint8_t mask;
    uint32_t onSeconds;
    uint32_t offSeconds;
    bool enabled;
};

struct Config {
    uint8_t groups[kGroupCount];  // 0 = unused; each a mask of >= 2 ports
    uint16_t deadMs;
    PowerMode powerMode;
    uint8_t powerMask;
    uint8_t lastState;
    Cycle cycles[kCycleCount];
};

inline Config defaults()
{
    Config c;
    memset(&c, 0, sizeof(c));
    c.powerMode = PowerMode::Off;
    return c;
}

inline uint8_t bitCount(uint8_t v)
{
    uint8_t n = 0;
    for (; v; v &= static_cast<uint8_t>(v - 1)) ++n;
    return n;
}

inline uint8_t lowestBit(uint8_t v)
{
    return static_cast<uint8_t>(v & static_cast<uint8_t>(-static_cast<int>(v)));
}

inline uint8_t crc8(const uint8_t* data, size_t length)
{
    uint8_t crc = 0;
    for (size_t i = 0; i < length; ++i) {
        crc ^= data[i];
        for (uint8_t bit = 0; bit < 8; ++bit) {
            crc = (crc & 0x80) ? static_cast<uint8_t>((crc << 1) ^ 0x07) : static_cast<uint8_t>(crc << 1);
        }
    }
    return crc;
}

// Groups: subsets of outputMask with >= 2 ports, pairwise disjoint.
inline bool validGroups(const uint8_t* groups, uint8_t outputMask)
{
    uint8_t used = 0;
    for (uint8_t i = 0; i < kGroupCount; ++i) {
        const uint8_t g = groups[i];
        if (g == 0) continue;
        if ((g & ~outputMask) != 0 || bitCount(g) < 2 || (g & used) != 0) return false;
        used |= g;
    }
    return true;
}

inline bool validCycle(const Cycle& c, uint8_t outputMask)
{
    if (!c.enabled) return (c.mask & ~outputMask) == 0;
    return c.mask != 0 && (c.mask & ~outputMask) == 0 && c.onSeconds >= 1 && c.onSeconds <= kMaxCycleSeconds &&
           c.offSeconds >= 1 && c.offSeconds <= kMaxCycleSeconds;
}

inline bool valid(const Config& c, uint8_t outputMask)
{
    if (!validGroups(c.groups, outputMask) || c.deadMs > kMaxDeadMs) return false;
    if (static_cast<uint8_t>(c.powerMode) > static_cast<uint8_t>(PowerMode::Restore)) return false;
    if ((c.powerMask & ~outputMask) != 0) return false;
    uint8_t cycleMasks = 0;
    for (const Cycle& cycle : c.cycles) {
        if (!validCycle(cycle, outputMask)) return false;
        if (cycle.enabled) {
            if ((cycle.mask & cycleMasks) != 0) return false;  // two cycles on one port fight
            cycleMasks |= cycle.mask;
        }
    }
    return true;
}

inline void putLe32(uint8_t* p, uint32_t v)
{
    for (uint8_t i = 0; i < 4; ++i) p[i] = static_cast<uint8_t>(v >> (8 * i));
}

inline uint32_t getLe32(const uint8_t* p)
{
    return static_cast<uint32_t>(p[0]) | (static_cast<uint32_t>(p[1]) << 8) | (static_cast<uint32_t>(p[2]) << 16) |
           (static_cast<uint32_t>(p[3]) << 24);
}

inline void encode(const Config& c, uint8_t out[kRecordSize])
{
    memset(out, 0, kRecordSize);
    out[0] = 'R';
    out[1] = 'P';
    out[2] = kVersion;
    memcpy(out + 3, c.groups, kGroupCount);
    out[7] = static_cast<uint8_t>(c.deadMs);
    out[8] = static_cast<uint8_t>(c.deadMs >> 8);
    out[9] = static_cast<uint8_t>(c.powerMode);
    out[10] = c.powerMask;
    out[11] = c.lastState;
    for (uint8_t i = 0; i < kCycleCount; ++i) {
        uint8_t* p = out + 12 + i * 10;
        p[0] = c.cycles[i].mask;
        putLe32(p + 1, c.cycles[i].onSeconds);
        putLe32(p + 5, c.cycles[i].offSeconds);
        p[9] = c.cycles[i].enabled ? 1 : 0;
    }
    out[kRecordSize - 1] = crc8(out, kRecordSize - 1);
}

// false (and defaults) for blank, legacy or corrupt bytes, or a record that is not
// valid for this board's outputs.
inline bool decode(const uint8_t in[kRecordSize], uint8_t outputMask, Config& c)
{
    c = defaults();
    if (in[0] != 'R' || in[1] != 'P' || in[2] != kVersion || crc8(in, kRecordSize - 1) != in[kRecordSize - 1]) {
        return false;
    }
    Config read = defaults();
    memcpy(read.groups, in + 3, kGroupCount);
    read.deadMs = static_cast<uint16_t>(in[7] | (in[8] << 8));
    read.powerMode = static_cast<PowerMode>(in[9]);
    read.powerMask = in[10];
    read.lastState = static_cast<uint8_t>(in[11] & outputMask);
    for (uint8_t i = 0; i < kCycleCount; ++i) {
        const uint8_t* p = in + 12 + i * 10;
        read.cycles[i].mask = p[0];
        read.cycles[i].onSeconds = getLe32(p + 1);
        read.cycles[i].offSeconds = getLe32(p + 5);
        read.cycles[i].enabled = (p[9] & 1) != 0;
    }
    if (!valid(read, outputMask)) return false;
    c = read;
    return true;
}

// At most one ON port per group: newly switched-on ports win over ports already
// ON; among several new ones the lowest bit wins.
inline uint8_t resolveGroups(const uint8_t* groups, uint8_t current, uint8_t requested)
{
    const uint8_t newlyOn = static_cast<uint8_t>(requested & ~current);
    for (uint8_t i = 0; i < kGroupCount; ++i) {
        const uint8_t g = groups[i];
        if (g == 0 || bitCount(static_cast<uint8_t>(requested & g)) < 2) continue;
        const uint8_t fresh = static_cast<uint8_t>(newlyOn & g);
        const uint8_t keep = lowestBit(fresh != 0 ? fresh : static_cast<uint8_t>(requested & g));
        requested = static_cast<uint8_t>((requested & ~g) | keep);
    }
    return requested;
}

// Power-on outputs; always interlock-safe.
inline uint8_t powerOnState(const Config& c, uint8_t outputMask)
{
    uint8_t port = 0;
    if (c.powerMode == PowerMode::On) port = c.powerMask;
    if (c.powerMode == PowerMode::Restore) port = c.lastState;
    return resolveGroups(c.groups, 0, static_cast<uint8_t>(port & outputMask));
}

// Interlock with dead time. Call every TaskDevice cycle with the arbiter's result.
class InterlockGate {
public:
    uint8_t apply(const Config& c, uint8_t current, uint8_t requested, uint32_t nowMs)
    {
        // A new action in a group (its requested bits differ from the current ones)
        // replaces a pending switch-on in that group.
        for (uint8_t i = 0; i < kGroupCount; ++i) {
            const uint8_t g = c.groups[i];
            if (g != 0 && (pending_ & g) != 0 && (requested & g) != (current & g)) pending_ &= static_cast<uint8_t>(~g);
        }
        uint8_t out = resolveGroups(c.groups, current, requested);
        if (c.deadMs > 0) {
            for (uint8_t i = 0; i < kGroupCount; ++i) {
                const uint8_t g = c.groups[i];
                if (g == 0) continue;
                const uint8_t fresh = static_cast<uint8_t>(out & g & ~current);
                const uint8_t others = static_cast<uint8_t>(current & g & ~fresh);
                if (fresh != 0 && others != 0) {
                    out &= static_cast<uint8_t>(~g);  // everything in the group OFF now
                    pending_ = static_cast<uint8_t>((pending_ & ~g) | fresh);
                    dueMs_ = nowMs + c.deadMs;
                }
            }
        }
        if (pending_ != 0 && static_cast<int32_t>(nowMs - dueMs_) >= 0) {
            for (uint8_t i = 0; i < kGroupCount; ++i) {
                const uint8_t g = c.groups[i];
                const uint8_t p = static_cast<uint8_t>(pending_ & g);
                if (p != 0 && (out & g) == 0) out |= p;
            }
            pending_ = 0;
        }
        return out;
    }

    uint8_t pending() const { return pending_; }
    void reset() { pending_ = 0; }

private:
    uint8_t pending_ = 0;
    uint32_t dueMs_ = 0;
};

// Cycle timers: emits ON / OFF edges; manual changes between two edges stay
// until the next edge (like schedules).
class CycleRunner {
public:
    struct Edges {
        uint8_t on;
        uint8_t off;
    };

    // Configuration changed: restart every cycle with an ON phase at nowMs.
    void restart(uint32_t nowMs)
    {
        for (uint8_t i = 0; i < kCycleCount; ++i) {
            state_[i].started = false;
        }
        (void)nowMs;
    }

    Edges step(const Config& c, uint32_t nowMs)
    {
        Edges edges = {0, 0};
        for (uint8_t i = 0; i < kCycleCount; ++i) {
            const Cycle& cycle = c.cycles[i];
            State& s = state_[i];
            if (!cycle.enabled || cycle.mask == 0) {
                s.started = false;
                continue;
            }
            if (!s.started) {
                s.started = true;
                s.on = true;
                s.phaseStartMs = nowMs;
                edges.on |= cycle.mask;
                continue;
            }
            const uint32_t length = (s.on ? cycle.onSeconds : cycle.offSeconds) * 1000UL;
            if (nowMs - s.phaseStartMs >= length) {
                s.on = !s.on;
                s.phaseStartMs += length;
                // Far behind (task stalled): resync instead of firing a burst of edges.
                if (nowMs - s.phaseStartMs >= length) s.phaseStartMs = nowMs;
                if (s.on) edges.on |= cycle.mask;
                else edges.off |= cycle.mask;
            }
        }
        edges.on = static_cast<uint8_t>(edges.on & ~edges.off);
        return edges;
    }

    bool phaseOn(uint8_t index) const { return index < kCycleCount && state_[index].started && state_[index].on; }

private:
    struct State {
        bool started = false;
        bool on = false;
        uint32_t phaseStartMs = 0;
    };
    State state_[kCycleCount];
};

}  // namespace relay_policy

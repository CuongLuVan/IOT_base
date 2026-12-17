// This file is identical in DeviceIOT and DeviceIOT8266 (tools/check_shared_files.sh).

#include "RelayPolicy.h"

#include <Arduino.h>
#include <string.h>

#include "DebugInfo.h"
#include "Memory.h"
#include "Sync.h"
#include "define_All.h"

static_assert(RELAY_POLICY_EEPROM_SIZE == relay_policy::kRecordSize, "relay policy record size");

namespace {
// Written by the network task (set*), TaskDevice (noteOutput); read by
// TaskDevice (snapshot) and SystemTask (stage).
platform_sync::Mutex mutex;
relay_policy::Config config = relay_policy::defaults();
platform_sync::AtomicU32 changes;
platform_sync::DirtyFlag dirty;

template <typename Edit>
bool edit(Edit change)
{
    platform_sync::ScopedLock lock(mutex);
    if (!lock.locked()) return false;
    relay_policy::Config next = config;
    change(next);
    if (!relay_policy::valid(next, DEVICE_OUTPUT_MASK)) return false;
    uint8_t before[relay_policy::kRecordSize];
    uint8_t after[relay_policy::kRecordSize];
    relay_policy::encode(config, before);
    relay_policy::encode(next, after);
    if (memcmp(before, after, sizeof(after)) != 0) {
        config = next;
        changes.store(changes.load() + 1);
        dirty.set();
    }
    return true;
}
}  // namespace

void RelayPolicy::setup()
{
    if (!mutex.create()) {
        DEVICE_LOG_ERROR("[Relay] Cannot create mutex; relay policy fixed at defaults");
    }
    uint8_t bytes[RELAY_POLICY_EEPROM_SIZE];
    const bool read = Memory::GetInstance()->readBytes(RELAY_POLICY_EEPROM_ADDRESS, bytes, sizeof(bytes));
    relay_policy::Config loaded;
    if (!read || !relay_policy::decode(bytes, DEVICE_OUTPUT_MASK, loaded)) {
        loaded = relay_policy::defaults();
    }
    config = loaded;
    (void)dirty.takeIfSet();
    DEVICE_LOGF_INFO("[Relay] Interlock 0x%02X 0x%02X dead %u ms, power-on mode %u, EEPROM %d..%d\n", config.groups[0],
                     config.groups[1], static_cast<unsigned>(config.deadMs),
                     static_cast<unsigned>(config.powerMode), RELAY_POLICY_EEPROM_ADDRESS,
                     RELAY_POLICY_EEPROM_ADDRESS + RELAY_POLICY_EEPROM_SIZE - 1);
}

relay_policy::Config RelayPolicy::snapshot()
{
    platform_sync::ScopedLock lock(mutex);
    if (!lock.locked()) return relay_policy::defaults();
    return config;
}

uint32_t RelayPolicy::generation()
{
    return changes.load();
}

bool RelayPolicy::setInterlock(const uint8_t groups[relay_policy::kGroupCount], uint16_t deadMs)
{
    return edit([&](relay_policy::Config& c) {
        memcpy(c.groups, groups, relay_policy::kGroupCount);
        c.deadMs = deadMs;
    });
}

bool RelayPolicy::setPowerOn(relay_policy::PowerMode mode, uint8_t mask)
{
    return edit([&](relay_policy::Config& c) {
        c.powerMode = mode;
        c.powerMask = mask;
    });
}

bool RelayPolicy::setCycle(uint8_t index, const relay_policy::Cycle& cycle)
{
    if (index >= relay_policy::kCycleCount) return false;
    return edit([&](relay_policy::Config& c) { c.cycles[index] = cycle; });
}

void RelayPolicy::noteOutput(uint8_t port)
{
    platform_sync::ScopedLock lock(mutex);
    if (!lock.locked()) return;
    // Only Restore needs it; other modes never write the EEPROM on output changes.
    if (config.powerMode != relay_policy::PowerMode::Restore || config.lastState == port) return;
    config.lastState = port;
    dirty.set();  // not a configuration change: no generation bump
}

bool RelayPolicy::stage()
{
    if (!dirty.takeIfSet()) return false;
    uint8_t bytes[RELAY_POLICY_EEPROM_SIZE];
    {
        platform_sync::ScopedLock lock(mutex);
        if (!lock.locked()) {
            dirty.set();
            return false;
        }
        relay_policy::encode(config, bytes);
    }
    if (!Memory::GetInstance()->stageBytes(RELAY_POLICY_EEPROM_ADDRESS, bytes, sizeof(bytes))) {
        DEVICE_LOG_ERROR("[Relay] EEPROM region unavailable; relay policy not saved");
        return false;
    }
    return true;
}

#pragma once

// Interlock, power-on state and cycle timers of the outputs (RelayPolicyCore.h,
// docs/Relay.md). Settings change from the network task (com 17 / com 18),
// TaskDevice applies them every cycle, SystemTask saves them through
// Automation::flushSettingsIfDue (one debounced EEPROM commit).
//
// This file is identical in DeviceIOT and DeviceIOT8266 (tools/check_shared_files.sh).

#include <stdint.h>

#include "RelayPolicyCore.h"

class RelayPolicy {
public:
    // Loads the record; call from TaskDevice::setup (after Memory::begin) so the
    // power-on state is known before the first output write.
    static void setup();
    static relay_policy::Config snapshot();
    // Bumped by every change: TaskDevice restarts cycles / interlock state.
    static uint32_t generation();
    static bool setInterlock(const uint8_t groups[relay_policy::kGroupCount], uint16_t deadMs);
    static bool setPowerOn(relay_policy::PowerMode mode, uint8_t mask);
    // index 0..kCycleCount-1
    static bool setCycle(uint8_t index, const relay_policy::Cycle& cycle);
    // TaskDevice: the outputs after a user action (command, button, schedule,
    // countdown); kept for PowerMode::Restore only. Cycle and threshold edges
    // are not noted (flash wear).
    static void noteOutput(uint8_t port);
    // SystemTask (Automation): copies a changed record into the EEPROM RAM copy.
    static bool stage();
};

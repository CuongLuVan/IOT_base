// Handlers of the device commands (protocol_commands.h). Each one validates
// its fields, acts, and answers through context.reply. Every command is
// idempotent, so a QoS 1 redelivery is safe.
//
// This file is identical in DeviceIOT and DeviceIOT8266 (tools/check_shared_files.sh).

#include <stdint.h>

#include "Countdown.h"
#include "DebugInfo.h"
#include "MqttInternal.h"
#include "OnTimer.h"
#include "RelayPolicy.h"
#include "ScheduleCore.h"
#include "ScheduleEngine.h"
#include "TaskDevice.h"
#include "ThresholdControl.h"

namespace mqtt {
namespace {

// Range of "ye" of a once schedule: the 16-bit day number of ScheduleCore.h.
constexpr long kScheduleYearMin = 2024;
constexpr long kScheduleYearMax = 2149;
// A threshold rule is 4 bytes packed in a non-negative JSON integer.
constexpr long kThresholdValueMax = INT32_MAX;
// Marks a field without a default: missing -> invalid.
constexpr long kRequired = -1;

// {"ho","mi","we","po","pos","au"[,"en"][,"ye","mo","da"]} -> entry.
CommandResult parseScheduleEntry(JsonVariantConst fields, schedule::Entry& entry)
{
    long hour, minute, weekday, portMask, portState, autoOff;
    if (!readIntField(fields, "ho", kRequired, 0, 23, hour) || !readIntField(fields, "mi", kRequired, 0, 59, minute)) {
        return CommandResult::invalid("ho (0-23) and mi (0-59) are required");
    }
    if (!readIntField(fields, "we", kRequired, 0, 127, weekday)) {
        return CommandResult::invalid("we bitmask (0-127, 0 = once) is required");
    }
    if (!readIntField(fields, "po", AUTOMATION_PORT_MASK, 1, 255, portMask) ||
        !readIntField(fields, "pos", kRequired, 0, 255, portState)) {
        return CommandResult::invalid("pos (0-255) is required; po must be 1-255");
    }
    if (!readIntField(fields, "au", 0, 0, 65535, autoOff)) {
        return CommandResult::invalid("au must be 0-65535 seconds");
    }

    entry = {};
    entry.hour = static_cast<uint8_t>(hour);
    entry.minute = static_cast<uint8_t>(minute);
    entry.weekday = static_cast<uint8_t>(weekday);
    entry.portMask = static_cast<uint8_t>(portMask);
    entry.portState = static_cast<uint8_t>(portState);
    entry.autoOff = static_cast<uint16_t>(autoOff);
    JsonVariantConst enabled = fields["en"];
    const bool isEnabled = enabled.is<bool>() ? enabled.as<bool>() : (enabled | 1) != 0;
    entry.flags = isEnabled ? schedule::kFlagEnabled : 0;

    if (entry.weekday == schedule::kWeekdayOnce) {
        long year, month, day;
        if (!readIntField(fields, "ye", kRequired, kScheduleYearMin, kScheduleYearMax, year) ||
            !readIntField(fields, "mo", kRequired, 1, 12, month) || !readIntField(fields, "da", kRequired, 1, 31, day) ||
            !schedule::isValidDate(year, month, day)) {
            return CommandResult::invalid("once schedule (we 0) needs a valid ye/mo/da");
        }
        entry.day = static_cast<uint16_t>(schedule::daysFromCivil(year, month, day));
    }
    return CommandResult::ok();
}

}  // namespace

// {"com":1,"value":<bits>[,"mask":<bits>]}: value may only contain output
// bits (DEVICE_OUTPUT_MASK); optional mask 0-255 limits the outputs that
// change (0 = all). Reply: the short status with "rc":1 / "rs".
void handleControlCommand(const CommandContext& context)
{
    long value = 0;
    long mask = 0;
    if (!readIntField(context.fields, "value", kRequired, 0, 255, value) || (value & ~DEVICE_OUTPUT_MASK) != 0 ||
        !readIntField(context.fields, "mask", 0, 0, 255, mask)) {
        DEVICE_LOG_WARNING("[MQTT] Rejected control: value must only use output bits, mask 0-255");
        status::sendResult(context.reply, COMMAND_TYPE_CONTROL, CommandStatus::Invalid);
        return;
    }
    DeviceCommand command = {};
    command.commandType = COMMAND_TYPE_CONTROL;
    command.commandValue = static_cast<uint8_t>(value);
    command.reserved = COMMAND_RESERVED_CONTROL;
    command.portMask = static_cast<uint8_t>(mask);
    if (!TaskDevice::postCommand(command)) {
        DEVICE_LOG_WARNING("[MQTT] Device command queue is full");
        status::sendResult(context.reply, COMMAND_TYPE_CONTROL, CommandStatus::NotReady);
        return;
    }
    // Sent before TaskDevice applies the command: "co" may still show the old outputs.
    status::sendShortReply(context.reply, COMMAND_TYPE_CONTROL, CommandStatus::Ok);
}

// {"com":2}: the full status report.
void handleStatusCommand(const CommandContext& context)
{
    status::sendReport(context.reply, COMMAND_TYPE_STATUS, CommandResult::ok());
}

// {"com":4,"value":N[,"mask":ports]}: switch the ports on after N seconds
// (1-86400), once; 0 cancels, no value only reports. mask defaults to every
// automation port. Lost on reboot.
void handleCountdownCommand(const CommandContext& context)
{
    CommandResult result = CommandResult::ok();
    long seconds = 0;
    long mask = 0;
    if (context.fields["value"].isNull()) {
        result.message = "Countdown status";
    } else if (!readIntField(context.fields, "value", kRequired, 0, countdown::kMaxSeconds, seconds) ||
               !readIntField(context.fields, "mask", AUTOMATION_PORT_MASK, 1, 255, mask) ||
               (mask & ~AUTOMATION_PORT_MASK) != 0) {
        result = CommandResult::invalid("value must be 0 (cancel) or 1-86400 s; mask must only contain output ports");
    } else if (seconds == 0) {
        Countdown::cancel();
        result.message = "Countdown cancelled";
    } else if (Countdown::start(static_cast<uint32_t>(seconds), static_cast<uint8_t>(mask))) {
        result.message = "Countdown started";
    } else {
        result = CommandResult::make(CommandStatus::NotReady, "Countdown not ready");
    }
    if (result.isOk()) {
        DEVICE_LOGF_INFO("[Countdown] %s\n", result.message);
    } else {
        DEVICE_LOGF_WARNING("[Countdown] %s\n", result.message);
    }
    status::sendReport(context.reply, COMMAND_TYPE_COUNTDOWN, result);
}

// {"com":5,"value":N}: auto-OFF on-timer of N seconds (1-86400, 0 = off),
// independent of schedules; no value only reports ("tim").
void handleOnTimerCommand(const CommandContext& context)
{
    CommandResult result = CommandResult::ok();
    long seconds = 0;
    if (!context.fields["value"].isNull() &&
        (!readIntField(context.fields, "value", kRequired, 0, on_timer::kMaxSeconds, seconds) ||
         !OnTimer::set(static_cast<uint32_t>(seconds)))) {
        result = CommandResult::invalid("value must be 0 (off) or 1-86400 seconds");
        DEVICE_LOGF_WARNING("[OnTimer] %s\n", result.message);
    }
    status::sendReport(context.reply, COMMAND_TYPE_ON_TIMER, result);
}

// {"com":7}: Ascon key handshake. The reply always goes to the broker, never
// into a LAN response: the server learns session keys only over MQTT.
void handleHandshakeCommand(const CommandContext& context)
{
    if (!ascon::kEnabled) {
        DEVICE_LOG_WARNING("[ASCON] Handshake requested but Ascon is disabled");
        status::sendResult(context.reply, context.com, CommandStatus::Invalid);
        return;
    }
    if (!ascon::announceKey()) {
        DEVICE_LOG_WARNING("[ASCON] Handshake reply failed");
    }
}

// Schedules (docs/Schedule.md):
//   {"com":8,"id":1,"ho":7,"mi":30,"we":31,"po":1,"pos":1,"au":600}  add
//   {"com":9,...same fields...} update, {"com":10,"id":1} delete,
//   {"com":11,"id":1,"value":1|0} enable / disable, {"com":12} clear,
//   {"com":13,"fr":1} list one page (ScheduleEngine::listJson).
// Optional: "en":0 (saved disabled), "ye"/"mo"/"da" for a once schedule (we 0).
// Every command except list is answered with the status report (rc/rs/id).
void handleScheduleCommand(const CommandContext& context)
{
    const long com = context.com;
    if (com == COMMAND_TYPE_SCHEDULE_LIST) {
        long firstId = 1;
        if (!readIntField(context.fields, "fr", 1, 1, SCHEDULE_MAX_COUNT, firstId)) {
            firstId = 1;
        }
        const String page = ScheduleEngine::listJson(static_cast<uint8_t>(firstId));
        if (page.length() > 0) {
            (void)context.reply.sendText(page);
        }
        return;
    }

    CommandResult result = CommandResult::ok();
    long id = 0;
    if (com == COMMAND_TYPE_SCHEDULE_CLEAR) {
        result = ScheduleEngine::clear();
    } else {
        if (!readIntField(context.fields, "id", kRequired, 1, SCHEDULE_MAX_COUNT, id)) {
            id = 0;  // ScheduleEngine rejects id 0.
        }
        const uint8_t scheduleId = static_cast<uint8_t>(id);
        switch (com) {
            case COMMAND_TYPE_SCHEDULE_ADD:
            case COMMAND_TYPE_SCHEDULE_UPDATE: {
                schedule::Entry entry;
                result = parseScheduleEntry(context.fields, entry);
                if (result.isOk()) {
                    result = com == COMMAND_TYPE_SCHEDULE_ADD ? ScheduleEngine::add(scheduleId, entry)
                                                              : ScheduleEngine::update(scheduleId, entry);
                }
                break;
            }
            case COMMAND_TYPE_SCHEDULE_DELETE:
                result = ScheduleEngine::remove(scheduleId);
                break;
            default: {
                long enabled = 0;
                result = readIntField(context.fields, "value", kRequired, 0, 1, enabled)
                             ? ScheduleEngine::setEnabled(scheduleId, enabled == 1)
                             : CommandResult::invalid("value must be 1 (enable) or 0 (disable)");
                break;
            }
        }
    }
    if (!result.isOk()) {
        DEVICE_LOGF_WARNING("[Schedule] com:%ld id=%ld %s\n", com, id, result.message);
    }
    status::sendReport(context.reply, com, result, id);
}

// {"com":14,"id":1|2,"value":N}: sensor threshold rule (4 bytes packed in N,
// ThresholdControl.h); value 0 deletes, without "value" (and "id") only
// reports ("th" = both rules).
void handleThresholdCommand(const CommandContext& context)
{
    CommandResult result = CommandResult::ok();
    long id = 0;
    long value = 0;
    if (!context.fields["id"].isNull() || !context.fields["value"].isNull()) {
        if (!readIntField(context.fields, "id", kRequired, 1, threshold::kRuleCount, id)) {
            id = 0;
            result = CommandResult::invalid("id must be 1 or 2");
        } else if (!context.fields["value"].isNull() &&
                   (!readIntField(context.fields, "value", kRequired, 0, kThresholdValueMax, value) ||
                    !ThresholdControl::set(static_cast<uint8_t>(id), static_cast<uint32_t>(value)))) {
            result = CommandResult::invalid("invalid threshold rule (sensor, ports or flags)");
        }
    }
    if (!result.isOk()) {
        DEVICE_LOGF_WARNING("[Threshold] %s\n", result.message);
    }
    status::sendReport(context.reply, COMMAND_TYPE_THRESHOLD, result, id);
}


namespace {

void writeRelayPolicy(JsonDocument& reply, const relay_policy::Config& c)
{
    JsonArray groups = reply["il"].to<JsonArray>();
    for (uint8_t group : c.groups) groups.add(group);
    reply["dt"] = c.deadMs;
    reply["pm"] = static_cast<int>(c.powerMode);
    reply["pk"] = c.powerMask;
    JsonArray cycles = reply["cy"].to<JsonArray>();
    for (const relay_policy::Cycle& cycle : c.cycles) {
        JsonArray row = cycles.add<JsonArray>();
        row.add(cycle.mask);
        row.add(cycle.onSeconds);
        row.add(cycle.offSeconds);
        row.add(cycle.enabled ? 1 : 0);
    }
}

void sendRelayReply(ReplySink& sink, long com, CommandStatus status)
{
    JsonDocument reply;
    reply["rc"] = com;
    reply["rs"] = toWire(status);
    writeRelayPolicy(reply, RelayPolicy::snapshot());
    (void)sink.send(reply);
}

}  // namespace

// {"com":17}: read; {"com":17,"il":[m1..m4],"dt":ms} interlock groups (pairwise
// disjoint masks of >= 2 ports, [] = none) and dead time 0..10000 ms;
// {"com":17,"pm":0|1|2,"pk":mask} power-on state (0 off, 1 "pk" ports ON,
// 2 restore the last state). Reply {"rc":17,"rs":n,"il","dt","pm","pk","cy"}.
void handleRelayPolicyCommand(const CommandContext& context)
{
    const JsonVariantConst f = context.fields;
    bool ok = true;
    if (!f["il"].isNull() || !f["dt"].isNull()) {
        relay_policy::Config current = RelayPolicy::snapshot();
        uint8_t groups[relay_policy::kGroupCount];
        memcpy(groups, current.groups, sizeof(groups));
        if (!f["il"].isNull()) {
            JsonArrayConst list = f["il"].as<JsonArrayConst>();
            if (list.isNull() || list.size() > relay_policy::kGroupCount) {
                ok = false;
            } else {
                memset(groups, 0, sizeof(groups));
                uint8_t index = 0;
                for (JsonVariantConst item : list) {
                    if (!item.is<long>() || item.as<long>() < 0 || item.as<long>() > 255) ok = false;
                    else groups[index++] = static_cast<uint8_t>(item.as<long>());
                }
            }
        }
        long dead = current.deadMs;
        if (ok && !readIntField(f, "dt", current.deadMs, 0, relay_policy::kMaxDeadMs, dead)) ok = false;
        if (ok) ok = RelayPolicy::setInterlock(groups, static_cast<uint16_t>(dead));
    }
    if (ok && (!f["pm"].isNull() || !f["pk"].isNull())) {
        relay_policy::Config current = RelayPolicy::snapshot();
        long mode = static_cast<long>(current.powerMode);
        long mask = current.powerMask;
        ok = readIntField(f, "pm", mode, 0, 2, mode) && readIntField(f, "pk", mask, 0, 255, mask) &&
             RelayPolicy::setPowerOn(static_cast<relay_policy::PowerMode>(mode), static_cast<uint8_t>(mask));
    }
    if (!ok) DEVICE_LOG_WARNING("[Relay] Invalid interlock / power-on settings");
    sendRelayReply(context.reply, COMMAND_TYPE_RELAY_POLICY, ok ? CommandStatus::Ok : CommandStatus::Invalid);
}

// {"com":18,"id":1|2,"po":mask,"on":s,"of":s,"en":0|1}: cycle timer (ON "on"
// seconds, OFF "of" seconds, repeated; 1..86400). {"com":18,"id":n,"en":0}
// stops it. Two enabled cycles may not share a port. Reply as com 17.
void handleCycleCommand(const CommandContext& context)
{
    const JsonVariantConst f = context.fields;
    bool ok = true;
    if (!f["id"].isNull()) {
        long id = 0;
        ok = readIntField(f, "id", 0, 1, relay_policy::kCycleCount, id);
        if (ok) {
            relay_policy::Cycle cycle = RelayPolicy::snapshot().cycles[id - 1];
            long mask = cycle.mask;
            long on = cycle.onSeconds;
            long off = cycle.offSeconds;
            long enabled = cycle.enabled ? 1 : 0;
            ok = readIntField(f, "po", mask, 0, 255, mask) &&
                 readIntField(f, "on", on, 0, static_cast<long>(relay_policy::kMaxCycleSeconds), on) &&
                 readIntField(f, "of", off, 0, static_cast<long>(relay_policy::kMaxCycleSeconds), off) &&
                 readIntField(f, "en", 1, 0, 1, enabled);
            if (ok) {
                cycle.mask = static_cast<uint8_t>(mask);
                cycle.onSeconds = static_cast<uint32_t>(on);
                cycle.offSeconds = static_cast<uint32_t>(off);
                cycle.enabled = enabled == 1;
                ok = RelayPolicy::setCycle(static_cast<uint8_t>(id - 1), cycle);
            }
        }
    }
    if (!ok) DEVICE_LOG_WARNING("[Relay] Invalid cycle timer");
    sendRelayReply(context.reply, COMMAND_TYPE_CYCLE, ok ? CommandStatus::Ok : CommandStatus::Invalid);
}

}  // namespace mqtt

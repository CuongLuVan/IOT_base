// {"com":16}: IR air conditioner (docs/IrAc.md), DeviceIOT with SUPPORT_IR_AC.
//   {"com":16,"pr":"DAIKIN","md":1,"pw":1,"mo":2,"tp":26,"fn":0,"cid":123}
//   pr  protocol name as IRremoteESP8266 spells it (strToDecodeType), required
//   md  model of that protocol (optional, > 0)
//   pw  0 = off, 1 = on
//   mo  1 auto, 2 cool, 3 heat, 4 dry, 5 fan            (ignored when pw = 0)
//   tp  16..30 degrees Celsius                          (ignored when pw = 0)
//   fn  0 auto, 1 min, 2 low, 3 medium, 4 high, 5 max
//   cid command id chosen by the server, echoed back (0..2^31-1)
// Reply {"rc":16,"rs":<status>,"cid":<cid>}: rs 0 = the IR frame was sent, 2 =
// invalid field or unsupported protocol. IR is one-way: rs 0 does not prove the
// AC received it, so the server never reports the AC state as confirmed.

#include "define_All.h"

#if defined(ESP32) && SUPPORT_IR_AC

#include <IRac.h>
#include <IRutils.h>

#include "DebugInfo.h"
#include "MqttInternal.h"
#include "board_pins.h"

#ifndef IR_AC_SEND_PIN
#error "SUPPORT_IR_AC needs IR_AC_SEND_PIN in board_pins.h."
#endif

namespace mqtt {
namespace {

constexpr long kMinCelsius = 16;
constexpr long kMaxCelsius = 30;
constexpr long kMaxCommandId = 2147483646L;

void sendReply(ReplySink& sink, CommandStatus status, long commandId, const char* reason = nullptr)
{
    if (reason != nullptr) {
        DEVICE_LOGF_WARNING("[IR AC] %s\n", reason);
    }
    JsonDocument reply;
    reply["rc"] = static_cast<int>(COMMAND_TYPE_IR_AC);
    reply["rs"] = toWire(status);
    reply["cid"] = commandId;
    (void)sink.send(reply);
}

bool toMode(long wire, stdAc::opmode_t& mode)
{
    switch (wire) {
        case 1: mode = stdAc::opmode_t::kAuto; return true;
        case 2: mode = stdAc::opmode_t::kCool; return true;
        case 3: mode = stdAc::opmode_t::kHeat; return true;
        case 4: mode = stdAc::opmode_t::kDry; return true;
        case 5: mode = stdAc::opmode_t::kFan; return true;
        default: return false;
    }
}

bool toFan(long wire, stdAc::fanspeed_t& fan)
{
    switch (wire) {
        case 0: fan = stdAc::fanspeed_t::kAuto; return true;
        case 1: fan = stdAc::fanspeed_t::kMin; return true;
        case 2: fan = stdAc::fanspeed_t::kLow; return true;
        case 3: fan = stdAc::fanspeed_t::kMedium; return true;
        case 4: fan = stdAc::fanspeed_t::kHigh; return true;
        case 5: fan = stdAc::fanspeed_t::kMax; return true;
        default: return false;
    }
}

IRac& irAc()
{
    static IRac instance(IR_AC_SEND_PIN);
    return instance;
}

}  // namespace

void handleIrAcCommand(const CommandContext& context)
{
    const JsonVariantConst fields = context.fields;
    long commandId = 0;
    if (!readIntField(fields, "cid", 0, 0, kMaxCommandId, commandId)) {
        sendReply(context.reply, CommandStatus::Invalid, 0, "invalid_cid");
        return;
    }
    const char* protocolName = fields["pr"] | "";
    const decode_type_t protocol = strToDecodeType(protocolName);
    if (protocol == decode_type_t::UNKNOWN || !IRac::isProtocolSupported(protocol)) {
        sendReply(context.reply, CommandStatus::Invalid, commandId, "unsupported_protocol");
        return;
    }
    long power = 0;
    long model = 0;
    long modeWire = 2;
    long celsius = 26;
    long fanWire = 0;
    if (!readIntField(fields, "pw", 1, 0, 1, power) || !readIntField(fields, "md", 0, 0, 32767, model) ||
        !readIntField(fields, "fn", 0, 0, 5, fanWire)) {
        sendReply(context.reply, CommandStatus::Invalid, commandId, "invalid_field");
        return;
    }
    if (power == 1 && (!readIntField(fields, "mo", 2, 1, 5, modeWire) ||
                       !readIntField(fields, "tp", 26, kMinCelsius, kMaxCelsius, celsius))) {
        sendReply(context.reply, CommandStatus::Invalid, commandId, "invalid_mode_or_temperature");
        return;
    }

    stdAc::state_t state;
    IRac::initState(&state);
    state.protocol = protocol;
    state.model = static_cast<int16_t>(model > 0 ? model : -1);
    state.power = power == 1;
    state.celsius = true;
    state.degrees = static_cast<float>(celsius);
    if (!toMode(modeWire, state.mode) || !toFan(fanWire, state.fanspeed)) {
        sendReply(context.reply, CommandStatus::Invalid, commandId, "invalid_mode_or_fan");
        return;
    }
    if (!state.power) {
        state.mode = stdAc::opmode_t::kOff;
    }
    if (!irAc().sendAc(state, nullptr)) {
        sendReply(context.reply, CommandStatus::NotReady, commandId, "ir_send_failed");
        return;
    }
    DEVICE_LOGF_INFO("[IR AC] %s pw=%ld mo=%ld tp=%ld fn=%ld cid=%ld\n", protocolName, power, modeWire, celsius, fanWire,
                     commandId);
    sendReply(context.reply, CommandStatus::Ok, commandId);
}

}  // namespace mqtt

#endif  // ESP32 && SUPPORT_IR_AC

#pragma once

#include <stdint.h>

// AHT10 temperature / humidity sensor (I2C 0x38). This header holds only the
// protocol constants and the frame decoder, so it has no Arduino dependency and
// can be unit tested on the host. The I2C transfers are in TaskSensor.cpp.
namespace aht10 {

constexpr uint8_t kI2cAddress = 0x38;
constexpr uint8_t kInitCommand[3] = {0xE1, 0x08, 0x00};
constexpr uint8_t kMeasureCommand[3] = {0xAC, 0x33, 0x00};
constexpr uint8_t kSoftResetCommand = 0xBA;
constexpr uint8_t kFrameSize = 6;
constexpr uint8_t kStatusBusy = 0x80;
constexpr uint8_t kStatusCalibrated = 0x08;

struct Reading {
    int humidityCenti;     // 5530 = 55.30 %RH
    int temperatureCenti;  // 2570 = 25.70 C
};

// frame: status, 20 bits humidity, 20 bits temperature. false while the sensor
// is still converting or when the value is out of range.
inline bool decode(const uint8_t (&frame)[kFrameSize], Reading& reading)
{
    if (frame[0] & kStatusBusy) return false;
    const uint32_t rawHumidity = (static_cast<uint32_t>(frame[1]) << 12) | (static_cast<uint32_t>(frame[2]) << 4) |
                                 (frame[3] >> 4);
    const uint32_t rawTemperature = (static_cast<uint32_t>(frame[3] & 0x0F) << 16) |
                                    (static_cast<uint32_t>(frame[4]) << 8) | frame[5];
    if (rawHumidity == 0 && rawTemperature == 0) return false;  // Bus floating / no data.
    reading.humidityCenti = static_cast<int>((static_cast<uint64_t>(rawHumidity) * 10000ULL) >> 20);
    reading.temperatureCenti = static_cast<int>((static_cast<uint64_t>(rawTemperature) * 20000ULL) >> 20) - 5000;
    return true;
}

}  // namespace aht10

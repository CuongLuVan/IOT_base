// TaskSensorCounter.cpp: build only when DEVICE_SERVICE_ID == DEVICE_SERVICE_PEOPLE_COUNTER (config_features.h).
#include "define_All.h"

#if DEVICE_SERVICE_ID == DEVICE_SERVICE_PEOPLE_COUNTER

#include "TaskSensor.h"

#include <VL53L0X.h>  // Pololu "VL53L0X" library.
#include <Wire.h>

#include "Aht10.h"
#include "DebugInfo.h"
#include "HighSpeedSampler.h"
#include "PassageCounter.h"
#include "Sync.h"
#include "TaskWatchdog.h"
#include "ThresholdControl.h"
#include "define_All.h"

namespace {

// While a high-speed capture runs the task never blocks; it still sleeps one
// tick and feeds the task watchdog this often.
constexpr uint32_t kCaptureYieldIntervalMs = 1000;

// TaskSensor only. Sensors on the I2C bus: AHT10 (temperature / humidity,
// every AHT10_SAMPLE_INTERVAL_MS) and VL53L0X (distance, entry counter).
VL53L0X rangeSensor;
passage::Counter passageCounter(PASSAGE_THRESHOLD_MM);
InfoSensor working = {};
bool captureRunning = false;

bool ahtPresent = false;
bool rangePresent = false;
uint32_t ahtNextSampleMs = 0;
uint32_t rangeNextPollMs = 0;
uint32_t rangeNextInitMs = 0;
uint8_t rangeTimeouts = 0;
constexpr uint8_t kRangeTimeoutsBeforeReinit = 5;

// Published copy: written by TaskSensor, read by copyLatest() in other tasks.
InfoSensor published = {};
bool hasSample = false;

bool scheduleDue(uint32_t nowMs, uint32_t deadlineMs)
{
    return static_cast<int32_t>(nowMs - deadlineMs) >= 0;
}

void publishSample()
{
    working.sampleSequence++;
    {
        platform_sync::CriticalSection section;
        published = working;
        hasSample = true;
    }
    ThresholdControl::evaluate(working);
}

// ---- AHT10 ----------------------------------------------------------------

bool ahtWrite(const uint8_t (&command)[3])
{
    Wire.beginTransmission(aht10::kI2cAddress);
    Wire.write(command, sizeof(command));
    return Wire.endTransmission() == 0;
}

bool ahtBegin()
{
    delay(40);  // Power-up time.
    if (!ahtWrite(aht10::kInitCommand)) return false;
    delay(10);
    return true;
}

bool ahtMeasure(aht10::Reading& reading)
{
    if (!ahtWrite(aht10::kMeasureCommand)) return false;
    for (uint8_t attempt = 0; attempt < 5; ++attempt) {
        delay(30);  // A conversion takes about 75 ms.
        uint8_t frame[aht10::kFrameSize] = {};
        if (Wire.requestFrom(static_cast<uint8_t>(aht10::kI2cAddress), aht10::kFrameSize) != aht10::kFrameSize) {
            return false;
        }
        for (uint8_t& byte : frame) byte = static_cast<uint8_t>(Wire.read());
        if (frame[0] & aht10::kStatusBusy) continue;
        return aht10::decode(frame, reading);
    }
    return false;
}

void serviceAht(uint32_t nowMs)
{
    if (!scheduleDue(nowMs, ahtNextSampleMs)) return;
    // Referenced to the previous deadline, so the 5-minute cadence does not drift.
    ahtNextSampleMs = nowMs + AHT10_SAMPLE_INTERVAL_MS;

    aht10::Reading reading = {};
    if (!ahtPresent) ahtPresent = ahtBegin();
    if (ahtPresent && ahtMeasure(reading)) {
        working.valueHumi = reading.humidityCenti;
        working.valueTemp = reading.temperatureCenti;
        if (!working.ahtValid) DEVICE_LOG_INFO("[Sensor] AHT10 online");
        working.ahtValid = true;
        DEVICE_LOGF_INFO("[Sensor] Temp=%d.%02d C, Humi=%d.%02d %%\n", reading.temperatureCenti / 100,
                         abs(reading.temperatureCenti % 100), reading.humidityCenti / 100,
                         reading.humidityCenti % 100);
        publishSample();
        return;
    }

    DEVICE_LOG_WARNING("[Sensor] AHT10 did not answer");
    ahtPresent = false;  // Re-initialize on the next attempt.
    if (working.ahtValid) {
        working.ahtValid = false;
        publishSample();
    }
}

// ---- VL53L0X + entry counter ---------------------------------------------

bool rangeBegin()
{
    rangeSensor.setTimeout(RANGE_READ_TIMEOUT_MS);
    if (!rangeSensor.init()) return false;
    rangeSensor.setMeasurementTimingBudget(RANGE_TIMING_BUDGET_US);
    rangeSensor.startContinuous();
    passageCounter.reset();
    return true;
}

void serviceRange(uint32_t nowMs)
{
    if (!rangePresent) {
        if (!scheduleDue(nowMs, rangeNextInitMs)) return;
        rangeNextInitMs = nowMs + RANGE_INIT_RETRY_MS;
        rangePresent = rangeBegin();
        if (rangePresent) {
            DEVICE_LOG_INFO("[Sensor] VL53 distance sensor online");
        } else {
            DEVICE_LOG_WARNING("[Sensor] VL53 init failed (check wiring, 3.3V, address 0x29); retrying");
        }
        return;
    }
    if (!scheduleDue(nowMs, rangeNextPollMs)) return;
    rangeNextPollMs = nowMs + RANGE_POLL_MS;

    const uint16_t distanceMm = rangeSensor.readRangeContinuousMillimeters();
    //DEVICE_LOGF_INFO("[Sensor distanceMm] Passage #%d (distance %u mm)\n", working.valueCount, distanceMm);
    
    if (rangeSensor.timeoutOccurred()) {
        // One missed reading keeps the far/near state; only a dead sensor is re-initialized.
        if (++rangeTimeouts >= kRangeTimeoutsBeforeReinit) {
            DEVICE_LOG_WARNING("[Sensor] VL53 not answering; re-initializing");
            working.distanceValid = false;
            rangePresent = false;
            rangeTimeouts = 0;
        }
        return;
    }
    rangeTimeouts = 0;
    working.valueDistance = distanceMm;
    working.distanceValid = true;
    // Out of range reads as ~8190 mm: empty doorway, i.e. "far".
    if (passageCounter.update(distanceMm)) {
        working.valueCount++;
        DEVICE_LOGF_INFO("[Sensor] Passage #%d (distance %u mm)\n", working.valueCount, distanceMm);
        publishSample();
    }
}

}  // namespace

void TaskSensor::setup()
{
    working = {};
#if SUPPORT_HIGH_SPEED_CAPTURE
    if (!HighSpeedSampler::GetInstance().setup()) {
        DEVICE_LOG_ERROR("[Sensor] High-speed sampler initialization failed; capture disabled");
    }
#endif
    Wire.begin(I2C_SDA_PIN, I2C_SCL_PIN);
    Wire.setClock(I2C_CLOCK_HZ);
    // Bus scan: expect 0x29 (VL53) and 0x38 (AHT10).
    for (uint8_t address = 1; address < 127; ++address) {
        Wire.beginTransmission(address);
        if (Wire.endTransmission() == 0) DEVICE_LOGF_INFO("[Sensor] I2C device found at 0x%02X\n", address);
    }
    DEVICE_LOG_INFO("[Sensor] AHT10 + VL53 initialized");
    // First temperature / humidity sample right away, then every 5 minutes.
    const uint32_t now = millis();
    ahtNextSampleMs = now;
    rangeNextInitMs = now;
    rangeNextPollMs = now;
}

void TaskSensor::taskRun(void* parameter)
{
    (void)parameter;
    task_watchdog::add(task_watchdog::Slot::Sensor);
    uint32_t lastYieldMs = millis();
    for (;;) {
        service();
        const uint32_t now = millis();
        if (!captureRunning) {
            task_watchdog::reset(task_watchdog::Slot::Sensor);
            vTaskDelay(platform_sync::timeoutTicks(SENSOR_TASK_POLL_MS));
        } else if (now - lastYieldMs >= kCaptureYieldIntervalMs) {
            lastYieldMs = now;
            task_watchdog::reset(task_watchdog::Slot::Sensor);
            vTaskDelay(1);
        }
    }
}

void TaskSensor::service()
{
    captureRunning = HighSpeedSampler::GetInstance().processSensorTask();
    if (captureRunning) return;

    const uint32_t now = millis();
    serviceRange(now);
    serviceAht(now);
}

bool TaskSensor::copyLatest(InfoSensor& destination)
{
    platform_sync::CriticalSection section;
    if (!hasSample) return false;
    destination = published;
    return true;
}

#endif  // DEVICE_SERVICE_ID == DEVICE_SERVICE_PEOPLE_COUNTER (AHT10 + VL53L0X passage counter)

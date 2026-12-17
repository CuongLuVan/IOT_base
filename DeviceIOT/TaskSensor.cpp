#include "TaskSensor.h"

// One sensor task for every device type. The parts that differ are selected by
// DEVICE_SERVICE_ID (config_features.h):
//   DEVICE_SERVICE_DUST             PM-D4 dust sensor over UART
//   DEVICE_SERVICE_PEOPLE_COUNTER   AHT10 + VL53L0X over I2C (passage counter)
// Only the chosen device's code and libraries are compiled.

#include "DebugInfo.h"
#include "HighSpeedSampler.h"
#include "Sync.h"
#include "TaskWatchdog.h"
#include "ThresholdControl.h"
#include "define_All.h"

#if DEVICE_SERVICE_ID == DEVICE_SERVICE_DUST
#include "AirQuality.h"
#include "PmD4.h"
#elif DEVICE_SERVICE_ID == DEVICE_SERVICE_PEOPLE_COUNTER
#include <VL53L0X.h>  // Pololu "VL53L0X" library.
#include <Wire.h>
#include <driver/gpio.h>

#include "Aht10.h"
#include "PassageCounter.h"
#endif

namespace {

// While a high-speed capture runs the task never blocks; it still sleeps one
// tick and feeds the task watchdog this often.
constexpr uint32_t kCaptureYieldIntervalMs = 1000;

// ---- State shared by every device type --------------------------------------
InfoSensor working = {};
bool captureRunning = false;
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

// ============================================================================
#if DEVICE_SERVICE_ID == DEVICE_SERVICE_DUST
// ---- Dust device: PM-D4 -----------------------------------------------------

pmd4::Parser pmd4Parser;
enum class PmD4PowerState : uint8_t { Warming, AwaitingFrame, Sleeping };
PmD4PowerState pmd4PowerState = PmD4PowerState::Sleeping;
uint32_t pmd4WakeStartedMs = 0;
uint32_t pmd4NextWakeMs = 0;

void discardPmD4Input()
{
    while (PMD4_SERIAL.available() > 0) (void)PMD4_SERIAL.read();
    pmd4Parser.reset();
}

void wakePmD4(uint32_t nowMs)
{
    digitalWrite(PMD4_SLEEP_PIN, HIGH);
    discardPmD4Input();
    pmd4WakeStartedMs = nowMs;
    pmd4PowerState = PmD4PowerState::Warming;
}

void sleepPmD4()
{
    digitalWrite(PMD4_SLEEP_PIN, LOW);
    // Keep the five-minute cadence referenced to wake-up time, not to the end
    // of frame parsing, so warm-up does not extend the sampling interval.
    pmd4NextWakeMs = pmd4WakeStartedMs + PMD4_SAMPLE_INTERVAL_MS;
    pmd4PowerState = PmD4PowerState::Sleeping;
}

// Consume all queued PM-D4 UART bytes. The sensor's 32-byte frame is checked
// by pmd4::Parser before a reading becomes visible to the rest of the device.
bool pollPmD4()
{
    pmd4::Reading data = {};
    bool frame = false;
    while (PMD4_SERIAL.available() > 0) {
        const int value = PMD4_SERIAL.read();
        if (value >= 0 && pmd4Parser.push(static_cast<uint8_t>(value), data)) frame = true;
    }
    if (frame) {
        working.valueDust_PM1 = data.pm1_0;
        working.valueDust_PM2_5 = data.pm2_5;
        working.valueDust_PM10 = data.pm10;


        working.valueDust = air_quality::pm25ToAqi(data.pm2_5);

        DEVICE_LOGF_INFO("[Sensor] PM1=%d ug/m3, PM2.5=%d ug/m3, PM10=%d ug/m3, AQI=%d\n",
                         working.valueDust_PM1, working.valueDust_PM2_5, working.valueDust_PM10,
                         working.valueDust);
        
        if (!working.pmsValid) DEVICE_LOG_INFO("[Sensor] PM-D4 dust sensor online");
        working.pmsValid = true;
        return true;
    }
    return false;
}

void servicePmD4(uint32_t nowMs)
{
    if (pmd4PowerState == PmD4PowerState::Sleeping) {
        if (scheduleDue(nowMs, pmd4NextWakeMs)) wakePmD4(nowMs);
        return;
    }
    if (pmd4PowerState == PmD4PowerState::Warming) {
        if (nowMs - pmd4WakeStartedMs < PMD4_WAKE_STABILIZE_MS) return;
        // Ignore frames produced during warm-up; accept the next complete one.
        discardPmD4Input();
        pmd4PowerState = PmD4PowerState::AwaitingFrame;
        return;
    }

    if (pollPmD4()) {
        publishSample();
        sleepPmD4();
        return;
    }
    if (nowMs - pmd4WakeStartedMs >= PMD4_WAKE_STABILIZE_MS + PMD4_FRAME_TIMEOUT_MS) {
        DEVICE_LOG_WARNING("[Sensor] PM-D4 did not provide a valid frame before timeout");
        if (working.pmsValid) {
            working.pmsValid = false;
            publishSample();
        }
        sleepPmD4();
    }
}

#elif DEVICE_SERVICE_ID == DEVICE_SERVICE_PEOPLE_COUNTER
// ---- People counter: AHT10 + VL53L0X ---------------------------------------

VL53L0X rangeSensor;
passage::Counter passageCounter(PASSAGE_THRESHOLD_MM);

bool ahtPresent = false;
bool rangePresent = false;
uint32_t ahtNextSampleMs = 0;
uint32_t rangeNextPollMs = 0;
uint32_t rangeNextInitMs = 0;
uint8_t rangeTimeouts = 0;
constexpr uint8_t kRangeTimeoutsBeforeReinit = 5;
bool i2cRecoveryDone = false;
uint32_t lastI2cRecoveryMs = 0;

// ---- I2C bus recovery -------------------------------------------------------

void startI2c()
{
    Wire.begin(I2C_SDA_PIN, I2C_SCL_PIN);
    Wire.setClock(I2C_CLOCK_HZ);
}

// Reads the pad level even while the pin belongs to the I2C controller
// (digitalRead() of the Arduino core refuses pins not attached as GPIO).
int pinLevel(int pin)
{
    return gpio_get_level(static_cast<gpio_num_t>(pin));
}

// Between transfers an idle bus reads SDA and SCL high (pull-ups). A slave
// that lost sync in the middle of a byte keeps SDA low and blocks every
// transfer until the power is cut: clock it out (up to 9 SCL pulses), send a
// STOP and restart the controller, then re-initialize both sensors. Runs only
// from TaskSensor, the only user of the bus.
void recoverI2cBusIfStuck(uint32_t nowMs)
{
    if (pinLevel(I2C_SDA_PIN) == HIGH && pinLevel(I2C_SCL_PIN) == HIGH) return;
    if (i2cRecoveryDone && nowMs - lastI2cRecoveryMs < I2C_BUS_RECOVERY_MIN_INTERVAL_MS) return;
    i2cRecoveryDone = true;
    lastI2cRecoveryMs = nowMs;
    DEVICE_LOGF_WARNING("[Sensor] I2C bus stuck (SDA=%d SCL=%d); recovering\n", pinLevel(I2C_SDA_PIN),
                        pinLevel(I2C_SCL_PIN));

    Wire.end();
    pinMode(I2C_SDA_PIN, INPUT_PULLUP);
    pinMode(I2C_SCL_PIN, OUTPUT_OPEN_DRAIN);
    digitalWrite(I2C_SCL_PIN, HIGH);
    delayMicroseconds(10);
    for (uint8_t pulse = 0; pulse < 9 && pinLevel(I2C_SDA_PIN) == LOW; ++pulse) {
        digitalWrite(I2C_SCL_PIN, LOW);
        delayMicroseconds(10);
        digitalWrite(I2C_SCL_PIN, HIGH);
        delayMicroseconds(10);
    }
    // STOP: SDA rises while SCL is high.
    pinMode(I2C_SDA_PIN, OUTPUT_OPEN_DRAIN);
    digitalWrite(I2C_SDA_PIN, LOW);
    delayMicroseconds(10);
    digitalWrite(I2C_SCL_PIN, HIGH);
    delayMicroseconds(10);
    digitalWrite(I2C_SDA_PIN, HIGH);
    delayMicroseconds(10);
    pinMode(I2C_SDA_PIN, INPUT_PULLUP);
    pinMode(I2C_SCL_PIN, INPUT_PULLUP);

    startI2c();
    DEVICE_LOGF_INFO("[Sensor] I2C bus after recovery: SDA=%d SCL=%d\n", pinLevel(I2C_SDA_PIN),
                     pinLevel(I2C_SCL_PIN));
    // Both sensors may have lost their configuration.
    ahtPresent = false;
    if (rangePresent) {
        rangePresent = false;
        working.distanceValid = false;
    }
    rangeTimeouts = 0;
    rangeNextInitMs = nowMs;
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
    // Soft reset first: clears a sensor left in a bad state by a failed transfer.
    Wire.beginTransmission(aht10::kI2cAddress);
    Wire.write(aht10::kSoftResetCommand);
    (void)Wire.endTransmission();
    delay(20);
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
    recoverI2cBusIfStuck(nowMs);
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
            recoverI2cBusIfStuck(nowMs);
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
            recoverI2cBusIfStuck(nowMs);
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

#endif  // DEVICE_SERVICE_ID
// ============================================================================

}  // namespace

void TaskSensor::setup()
{
#if DEVICE_SERVICE_ID == DEVICE_SERVICE_DUST
    working = {};
    if (!HighSpeedSampler::GetInstance().setup()) {
        DEVICE_LOG_ERROR("[Sensor] High-speed sampler initialization failed; capture disabled");
    }
    PMD4_SERIAL.begin(PMD4_SERIAL_BAUD_RATE, SERIAL_8N1, PMD4_RX_PIN, PMD4_TX_PIN);
    pinMode(PMD4_SLEEP_PIN, OUTPUT);
    wakePmD4(millis());
    DEVICE_LOG_INFO("[Sensor] PM-D4 initialized; waiting for first scheduled sample");
#elif DEVICE_SERVICE_ID == DEVICE_SERVICE_PEOPLE_COUNTER
    working = {};
    startI2c();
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
#endif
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
#if DEVICE_SERVICE_ID == DEVICE_SERVICE_DUST
    const bool wasCapturing = captureRunning;
    captureRunning = HighSpeedSampler::GetInstance().processSensorTask();
    if (captureRunning) return;
    if (wasCapturing) {
        // The UART buffer overflowed during the capture: drop its partial
        // PM-D4 frame before resuming normal sampling.
        discardPmD4Input();
    }

    const uint32_t now = millis();
    servicePmD4(now);
#elif DEVICE_SERVICE_ID == DEVICE_SERVICE_PEOPLE_COUNTER
    captureRunning = HighSpeedSampler::GetInstance().processSensorTask();
    if (captureRunning) return;

    const uint32_t now = millis();
    serviceRange(now);
    serviceAht(now);
#endif
}

bool TaskSensor::copyLatest(InfoSensor& destination)
{
    platform_sync::CriticalSection section;
    if (!hasSample) return false;
    destination = published;
    return true;
}

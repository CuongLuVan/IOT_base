// TaskSensorDust.cpp: build only when DEVICE_SERVICE_ID == DEVICE_SERVICE_DUST (config_features.h).
#include "define_All.h"

#if DEVICE_SERVICE_ID == DEVICE_SERVICE_DUST

#include "TaskSensor.h"

#include "AirQuality.h"
#include "DebugInfo.h"
#include "HighSpeedSampler.h"
#include "PmD4.h"
#include "Sync.h"
#include "TaskWatchdog.h"
#include "ThresholdControl.h"
#include "define_All.h"

namespace {

// While a high-speed capture runs the task never blocks; it still sleeps one
// tick and feeds the task watchdog this often.
constexpr uint32_t kCaptureYieldIntervalMs = 1000;

// TaskSensor only. PM-D4 is the only low-speed sensor in this build.
pmd4::Parser pmd4Parser;
InfoSensor working = {};
bool captureRunning = false;

enum class PmD4PowerState : uint8_t { Warming, AwaitingFrame, Sleeping };
PmD4PowerState pmd4PowerState = PmD4PowerState::Sleeping;
uint32_t pmd4WakeStartedMs = 0;
uint32_t pmd4NextWakeMs = 0;

// Published copy: written by TaskSensor, read by copyLatest() in other tasks.
InfoSensor published = {};
bool hasSample = false;

void publishSample();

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

bool scheduleDue(uint32_t nowMs, uint32_t deadlineMs)
{
    return static_cast<int32_t>(nowMs - deadlineMs) >= 0;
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

}  // namespace

void TaskSensor::setup()
{
    working = {};
    if (!HighSpeedSampler::GetInstance().setup()) {
        DEVICE_LOG_ERROR("[Sensor] High-speed sampler initialization failed; capture disabled");
    }
    PMD4_SERIAL.begin(PMD4_SERIAL_BAUD_RATE, SERIAL_8N1, PMD4_RX_PIN, PMD4_TX_PIN);
    pinMode(PMD4_SLEEP_PIN, OUTPUT);
    wakePmD4(millis());
    DEVICE_LOG_INFO("[Sensor] PM-D4 initialized; waiting for first scheduled sample");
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
}

bool TaskSensor::copyLatest(InfoSensor& destination)
{
    platform_sync::CriticalSection section;
    if (!hasSample) return false;
    destination = published;
    return true;
}

#endif  // DEVICE_SERVICE_ID == DEVICE_SERVICE_DUST (PM-D4 dust sensor)

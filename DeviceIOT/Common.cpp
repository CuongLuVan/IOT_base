#include "Common.h"

#include "define_All.h"

namespace {

#if ENABLE_COMPRESS_JSON
String joinValues(const int* values, size_t count)
{
    String text;
    text.reserve(count * 6);
    for (size_t i = 0; i < count; ++i) {
        if (i != 0) text += ',';
        text += values[i];
    }
    return text;
}
#else
// Centi-units (2750) to real units (27.5).
double fromCenti(int value)
{
    return value / 100.0;
}
#endif

}  // namespace

void writeDeviceInfo(JsonObject target, const InfoSensor& sensorValue, const InfoDeviceControl& statusDevice)
{
#if !ENABLE_COMPRESS_JSON
    target["se"] = DEVICE_SERVICE_ID;
    JsonObject va = target["va"].to<JsonObject>();
    va["humi"] = fromCenti(sensorValue.valueHumi);
    va["temp"] = fromCenti(sensorValue.valueTemp);
#if DEVICE_SERVICE_ID == DEVICE_SERVICE_DUST
    va["aqi"] = sensorValue.valueDust;
    va["pm25"] = sensorValue.valueDust_PM2_5;
    va["pm10"] = sensorValue.valueDust_PM10;
    va["pm1"] = sensorValue.valueDust_PM1;
#elif DEVICE_SERVICE_ID == DEVICE_SERVICE_PEOPLE_COUNTER
    va["distance"] = sensorValue.valueDistance;
    va["count"] = sensorValue.valueCount;
#endif
    va["status"] = sensorValue.valueControl;

    JsonObject co = target["co"].to<JsonObject>();
    co["port"] = statusDevice.device_port;
    co["click"] = statusDevice.button_click;
    co["button"] = statusDevice.button_status;
    co["count"] = statusDevice.count_info;
#else
#if DEVICE_SERVICE_ID == DEVICE_SERVICE_DUST
    const int va[] = {sensorValue.valueHumi,       sensorValue.valueTemp,      sensorValue.valueDust,
                      sensorValue.valueDust_PM2_5, sensorValue.valueDust_PM10, sensorValue.valueDust_PM1,
                      sensorValue.valueControl};
#elif DEVICE_SERVICE_ID == DEVICE_SERVICE_PEOPLE_COUNTER
    const int va[] = {sensorValue.valueHumi, sensorValue.valueTemp, sensorValue.valueDistance,
                      sensorValue.valueCount, sensorValue.valueControl};
#endif
    const int co[] = {statusDevice.device_port, statusDevice.button_click, statusDevice.button_status,
                      statusDevice.count_info};
    target["se"] = DEVICE_SERVICE_ID;
    target["va"] = joinValues(va, sizeof(va) / sizeof(va[0]));
    target["co"] = joinValues(co, sizeof(co) / sizeof(co[0]));
#endif
}

// Plaintext: the MQTT and HTTP senders apply Ascon themselves.
String getInfoDevice(const InfoSensor& sensorValue, const InfoDeviceControl& statusDevice)
{
    JsonDocument document;
    writeDeviceInfo(document.to<JsonObject>(), sensorValue, statusDevice);
    String response;
    response.reserve(measureJson(document) + 1);
    if (document.overflowed() || serializeJson(document, response) == 0) return String();
    return response;
}

bool sensorReading(const InfoSensor& sensorValue, uint8_t sensor, int32_t& value)
{
    switch (sensor) {
#if DEVICE_SERVICE_ID == DEVICE_SERVICE_DUST
        case 1: value = sensorValue.valueHumi; return sensorValue.dhtValid;
        case 2: value = sensorValue.valueTemp; return sensorValue.dhtValid;
        case 3: value = sensorValue.valueDust; return sensorValue.pmsValid;
        case 4: value = sensorValue.valueDust_PM2_5; return sensorValue.pmsValid;
        case 5: value = sensorValue.valueDust_PM10; return sensorValue.pmsValid;
        case 6: value = sensorValue.valueDust_PM1; return sensorValue.pmsValid;
#elif DEVICE_SERVICE_ID == DEVICE_SERVICE_PEOPLE_COUNTER
        case 1: value = sensorValue.valueHumi; return sensorValue.ahtValid;
        case 2: value = sensorValue.valueTemp; return sensorValue.ahtValid;
        case 3: value = sensorValue.valueDistance; return sensorValue.distanceValid;
        case 4: value = sensorValue.valueCount; return true;
#endif
        default: return false;
    }
}

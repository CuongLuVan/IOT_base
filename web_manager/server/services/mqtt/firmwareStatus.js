'use strict';
// Same decoder as contex_ai/backend/src/lib/firmwarePayload.js (separate apps, no shared package): keep both in step.
// Decodes the DeviceIOT / DeviceIOT8266 device status message (DeviceIOT/Common.h, writeDeviceInfo):
//   {"se":<service id>,"va":<sensors>,"co":<status>, ...status report fields}
// Two wire forms, chosen by ENABLE_COMPRESS_JSON in the firmware:
//   1: "va":"5012,2750,..." comma list, temperature / humidity in centi-units;
//   0: "va":{"humi":50.12,"temp":27.5,...}, real units.
// "co" is "port,click,button,count" or {"port","click","button","count"}.

// Field order of the comma form per service ("se"). Keep in step with Common.cpp.
const SERVICES = {
  // ESP32 (dust, PM-D4) and ESP8266 share se=2; the 8266 sends "humi,temp,adc".
  2: { name: 'dust', csv: ['humi', 'temp', 'aqi', 'pm25', 'pm10', 'pm1', 'status'] },
  3: { name: 'people_counter', csv: ['humi', 'temp', 'distance', 'count', 'status'] },
};
const CO_FIELDS = ['port', 'click', 'button', 'count'];
const CENTI = new Set(['humi', 'temp']);

const toNum = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function parseCsv(text, names, centi) {
  const parts = String(text).split(',');
  const out = {};
  names.forEach((name, i) => {
    const n = toNum(parts[i]);
    out[name] = n === null ? null : (centi && CENTI.has(name) ? n / 100 : n);
  });
  return out;
}

function isFirmwareStatus(data) {
  return Boolean(data) && data.se !== undefined && data.va !== undefined;
}

/**
 * Returns {service, serviceName, metrics:{temperature, humidity, aqi, pm25, pm10, pm1,
 * distance, peopleCount, control}, device:{port, click, button, count}, ip, replyTo, replyStatus}
 * or null when the message is not a firmware status message.
 */
function decodeFirmwareStatus(data) {
  if (!isFirmwareStatus(data)) return null;
  const service = toNum(data.se);
  const spec = SERVICES[service] || { name: `service_${service}`, csv: ['humi', 'temp'] };
  let va;
  if (typeof data.va === 'string') {
    const parts = data.va.split(',');
    // ESP8266 se=2 sends 3 values (humi,temp,adc), the ESP32 dust device 7.
    const names = service === 2 && parts.length === 3 ? ['humi', 'temp', 'adc'] : spec.csv;
    va = parseCsv(data.va, names, true);
  } else if (data.va && typeof data.va === 'object') {
    va = {};
    for (const [k, v] of Object.entries(data.va)) va[k] = toNum(v);
  } else {
    return null;
  }
  // ESP8266: "dht_valid":false = the DHT read failed, its humi/temp are not readings.
  if (data.dht_valid === false || data.dht_valid === 0) { va.humi = null; va.temp = null; }
  let co = {};
  if (typeof data.co === 'string') co = parseCsv(data.co, CO_FIELDS, false);
  else if (data.co && typeof data.co === 'object') for (const k of CO_FIELDS) co[k] = toNum(data.co[k]);

  return {
    service,
    serviceName: spec.name,
    metrics: {
      temperature: va.temp ?? null,
      humidity: va.humi ?? null,
      aqi: va.aqi ?? null,
      pm25: va.pm25 ?? null,
      pm10: va.pm10 ?? null,
      pm1: va.pm1 ?? null,
      distance: va.distance ?? null,
      peopleCount: va.count ?? null,
      control: va.status ?? null,
    },
    device: { port: co.port ?? null, click: co.click ?? null, button: co.button ?? null, count: co.count ?? null },
    ip: typeof data.ip === 'string' ? data.ip : null,
    replyTo: toNum(data.rc),
    replyStatus: toNum(data.rs),
  };
}

// Ascon envelope {"com":1,"value":"<hex>"}: only the device and its key holder can read it.
const isEncryptedEnvelope = (data) => Boolean(data) && data.com === 1 && typeof data.value === 'string' && data.se === undefined;

module.exports = { decodeFirmwareStatus, isFirmwareStatus, isEncryptedEnvelope, SERVICES };

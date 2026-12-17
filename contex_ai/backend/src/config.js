'use strict';
// All configuration comes from environment variables (.env, never committed).
// Broker credentials/keys are provisioned by the project owner; none live in this repo.
require('dotenv').config();

const bool = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(String(v)));
const num = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));

const config = {
  env: process.env.NODE_ENV || 'development',
  port: num(process.env.PORT, 4300),
  jwtSecret: process.env.JWT_SECRET || '',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '8h',
  db: {
    client: process.env.DB_CLIENT || 'sqlite', // sqlite | mysql
    filename: process.env.DB_FILE || './data/climate.sqlite',
    host: process.env.DB_HOST || '127.0.0.1',
    port: num(process.env.DB_PORT, 3306),
    user: process.env.DB_USER || '',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'smart_office_climate',
  },
  mqtt: {
    enabled: bool(process.env.MQTT_ENABLED, false),
    url: process.env.MQTT_URL || 'mqtts://127.0.0.1:2885',
    clientId: process.env.MQTT_CLIENT_ID || 'climate_backend',
    caPath: process.env.MQTT_CA_CERT || '',
    certPath: process.env.MQTT_CLIENT_CERT || '',
    keyPath: process.env.MQTT_CLIENT_KEY || '',
    keyPassphrase: process.env.MQTT_CLIENT_KEY_PASSPHRASE || '',
    hmacKeyId: process.env.MQTT_HMAC_KEY_ID || '',
    hmacSecret: process.env.MQTT_HMAC_SECRET || '',
    // Telemetry topics (device publishes pub_c/{clientId}; spec topic also accepted).
    telemetryTopics: (process.env.MQTT_TELEMETRY_TOPICS ||
      'pub_c/+,office/+/zone/+/sensor/+/telemetry,office/+/zone/+/sensor/+/status').split(','),
    acStatusTopic: process.env.MQTT_AC_STATUS_TOPIC || 'office/+/zone/+/ac/+/status',
  },
  ai: {
    url: process.env.AI_SERVICE_URL || '',
    token: process.env.AI_INTERNAL_TOKEN || '',
    timeoutMs: num(process.env.AI_TIMEOUT_MS, 4000),
  },
  weather: {
    enabled: bool(process.env.WEATHER_ENABLED, false),
    url: process.env.WEATHER_API_URL || 'https://api.open-meteo.com/v1/forecast',
    source: process.env.WEATHER_SOURCE || 'open-meteo',
    refreshMinutes: num(process.env.WEATHER_REFRESH_MIN, 30),
  },
  push: {
    publicKey: process.env.VAPID_PUBLIC_KEY || '',
    privateKey: process.env.VAPID_PRIVATE_KEY || '',
    subject: process.env.VAPID_SUBJECT || 'mailto:admin@example.com',
  },
  ingest: {
    maxSkewSeconds: num(process.env.INGEST_MAX_SKEW_SECONDS, 300),
    tempMin: num(process.env.TEMP_MIN, -10),
    tempMax: num(process.env.TEMP_MAX, 60),
    humMin: 0,
    humMax: 100,
    dedupeWindowSeconds: num(process.env.INGEST_DEDUPE_SECONDS, 3600),
  },
  scheduler: {
    enabled: bool(process.env.SCHEDULER_ENABLED, true),
    analysisEverySec: num(process.env.ANALYSIS_EVERY_SEC, 60),
    staleCheckEverySec: num(process.env.STALE_CHECK_EVERY_SEC, 30),
    proposalCheckEverySec: num(process.env.PROPOSAL_CHECK_EVERY_SEC, 15),
  },
  ac: {
    commandTimeoutSec: num(process.env.AC_COMMAND_TIMEOUT_SEC, 60),
    // resends of a SENT command that got no status/ack within commandTimeoutSec, then FAILED
    commandRetries: num(process.env.AC_COMMAND_RETRIES, 1),
    // simulate = no MQTT publish, marks command per device capability (dev/demo only)
    simulate: bool(process.env.AC_SIMULATE, false),
  },
  rateLimit: {
    feedbackMinIntervalSec: num(process.env.FEEDBACK_MIN_INTERVAL_SEC, 60),
    loginPerMinute: num(process.env.LOGIN_PER_MINUTE, 20),
  },
  corsOrigin: process.env.CORS_ORIGIN || '',
};

// Default per-zone settings (info.md §9). Initial trial values, stored per zone in zone_settings.
config.zoneDefaults = {
  max_step: 2,
  min_participants: 3,
  min_participation_ratio: 0.3,
  consensus_threshold: 0.6,
  feedback_window_min: 60,
  sensor_stale_after_sec: 300,
  proposal_ttl_sec: 900,
  max_reassign: 2,
  snooze_duration_sec: 600,
  manual_override_pause_min: 60,
  reeval_temp_delta: 1.0,
  min_setpoint_diff: 1,
  sensor_outlier_delta: 3.0,
  control_locked: 0,
};

module.exports = config;

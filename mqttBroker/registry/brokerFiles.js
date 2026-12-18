'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Cấu hình JSON của broker (thư mục mqttBroker/). CHỈ chạy trên máy broker:
 * web_manager và các backend khác thay đổi cấu hình qua Broker Registry API
 * (registry/api.js, HTTPS + mTLS), không bao giờ ghi các file này từ xa.
 * MqttBroker1885.js / AedesBroker / Mosquitto plugin đọc lại các file này ở MỖI
 * lần kết nối / publish / subscribe, nên ghi xong là có hiệu lực, không cần restart.
 *
 * Mọi thay đổi đi qua updateBrokerFiles: đọc + kiểm tra cấu trúc, sửa trong RAM,
 * ghi file tạm rồi rename; một file lỗi thì các file đã thay được trả lại nội dung cũ.
 * Hàm đồng bộ: trong một tiến trình Node hai lần ghi không bao giờ đan xen.
 */
const FILES = {
  acl: { name: 'mqtt_acl.json', array: 'rules' },
  clientIds: { name: 'mqtt_client_ids.json', array: 'clients' },
  deviceCerts: { name: 'mqtt_device_certs.json', array: 'devices' },
  users: { name: 'mqtt_users.json', array: 'users' },
  messageAuth: { name: 'mqtt_message_auth.json', object: 'keys' },
  // Certificates revoked through the registry: refused at connect even if a stale
  // entry remains elsewhere. Created on first use.
  revoked: { name: 'mqtt_revoked.json', array: 'certificates', initial: { certificates: [] } },
  // Identity status of each clientId (registry/identityGuard.js): quarantined /
  // compromised identities are refused at connect, renewal and registration.
  // Contains no secret (status, fingerprints, who / when / why).
  identity: { name: 'mqtt_identity_state.json', object: 'clients', initial: { clients: {} } },
};
// Rules written by the device-access service carry this marker.
const ACCOUNT_RULE_SOURCE = 'web_manager/device_access';

// Folder of the broker JSON files (default: mqttBroker/, next to this folder).
function brokerDirFromEnv() {
  return path.resolve(process.env.MQTT_BROKER_DIR || path.join(__dirname, '..'));
}

function readJson(filePath) {
  const value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid MQTT broker configuration: ' + path.basename(filePath));
  }
  return value;
}

/** Validated read of FILES (no write); a missing file with an initial value reads as that value. */
function readBrokerFiles(brokerDir, keys) {
  const settings = {};
  for (const key of keys) {
    const spec = FILES[key];
    if (!spec) throw new Error('Unknown broker file: ' + key);
    const file = path.join(brokerDir, spec.name);
    settings[key] = spec.initial && !fs.existsSync(file) ? JSON.parse(JSON.stringify(spec.initial)) : readJson(file);
    if (spec.array && !Array.isArray(settings[key][spec.array])) throw new Error('Invalid MQTT broker configuration array: ' + spec.array);
    if (spec.object) {
      const v = settings[key][spec.object];
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Invalid MQTT broker configuration object: ' + spec.object);
    }
  }
  return settings;
}

/**
 * keys: which FILES to load; mutate(settings) edits settings[key] in place.
 * Synchronous (like the original saveBrokerSettings) so a DB transaction can call it
 * and roll back when it throws.
 */
function updateBrokerFiles(brokerDir, keys, mutate) {
  const paths = {};
  const originals = {};
  const settings = {};
  for (const key of keys) {
    const spec = FILES[key];
    if (!spec) throw new Error('Unknown broker file: ' + key);
    paths[key] = path.join(brokerDir, spec.name);
    if (spec.initial && !fs.existsSync(paths[key])) {
      fs.writeFileSync(paths[key], JSON.stringify(spec.initial, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    }
    originals[key] = fs.readFileSync(paths[key], 'utf8');
    settings[key] = readJson(paths[key]);
    if (spec.array && !Array.isArray(settings[key][spec.array])) {
      throw new Error('Invalid MQTT broker configuration array: ' + spec.array);
    }
    if (spec.object) {
      const v = settings[key][spec.object];
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Invalid MQTT broker configuration object: ' + spec.object);
    }
  }
  mutate(settings);
  const temps = {};
  const changed = [];
  try {
    for (const key of keys) {
      temps[key] = paths[key] + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
      fs.writeFileSync(temps[key], JSON.stringify(settings[key], null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    }
    for (const key of keys) {
      fs.renameSync(temps[key], paths[key]);
      changed.push(key);
    }
  } catch (error) {
    changed.forEach((key) => fs.writeFileSync(paths[key], originals[key], { encoding: 'utf8', mode: 0o600 }));
    throw error;
  } finally {
    Object.values(temps).forEach((p) => { if (fs.existsSync(p)) fs.unlinkSync(p); });
  }
  return settings;
}

function upsertEntry(entries, key, id, value) {
  const index = entries.findIndex((entry) => entry[key] === id);
  if (index === -1) entries.push(value);
  else entries[index] = Object.assign({}, entries[index], value);
}

function removeEntries(entries, key, id) {
  for (let i = entries.length - 1; i >= 0; i--) if (entries[i][key] === id) entries.splice(i, 1);
}

/**
 * ACL rule of a user account (policy.buildAccountRule). No topic left -> the rule is
 * removed: the broker denies by default. Rules that are not ours with the same
 * clientId are refused (never overwrite a device or service rule).
 */
function syncAccountRule(brokerDir, clientId, account, rule) {
  return updateBrokerFiles(brokerDir, ['acl'], (s) => {
    const rules = s.acl.rules;
    const foreign = rules.find((r) => (r.clientId === clientId || r.username === clientId) && r.source !== ACCOUNT_RULE_SOURCE);
    if (foreign) throw new Error('Broker ACL already has a rule for ' + clientId + ' not managed by web_manager.');
    removeEntries(rules, 'clientId', clientId);
    if (rule.publish.length || rule.subscribe.length) {
      rules.push({
        clientId, publish: rule.publish, subscribe: rule.subscribe,
        source: ACCOUNT_RULE_SOURCE, account, devices: rule.devices, updatedAt: new Date().toISOString(),
      });
    }
  });
}

/**
 * Adds topic patterns to the EFFECTIVE (last) ACL rule of clientId; the broker does
 * not merge rules, so a new rule would hide the existing topics. Creates a rule
 * marked with source when the clientId has none. Existing patterns are kept.
 */
function ensureAclTopics(brokerDir, clientId, topics, source) {
  let added = 0;
  updateBrokerFiles(brokerDir, ['acl'], (s) => {
    const rules = s.acl.rules;
    let rule = null;
    rules.forEach((r) => { if (r && (r.clientId === clientId || r.username === clientId)) rule = r; });
    if (!rule) { rule = { clientId, publish: [], subscribe: [], source }; rules.push(rule); }
    for (const action of ['publish', 'subscribe']) {
      if (!Array.isArray(rule[action])) rule[action] = [];
      for (const t of topics[action] || []) if (!rule[action].includes(t)) { rule[action].push(t); added++; }
    }
  });
  return added;
}

module.exports = { FILES, ACCOUNT_RULE_SOURCE, brokerDirFromEnv, readBrokerFiles, updateBrokerFiles, upsertEntry, removeEntries, syncAccountRule, ensureAclTopics, readJson };

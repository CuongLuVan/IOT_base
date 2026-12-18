var mosca = require('mosca')
var events=require('events');
var fs = require('fs');
var crypto = require('crypto');
// Mosca 2.8.3 validates its options by passing a schema ID ("/Options") to
// jsonschema. jsonschema 1.5+ requires the schema object instead, which makes
// the broker exit before it can start. Resolve registered IDs for Mosca while
// preserving the validator's normal behaviour for schema objects/booleans.
var JsonSchemaValidator = require('jsonschema').Validator;
var jsonSchemaValidate = JsonSchemaValidator.prototype.validate;
JsonSchemaValidator.prototype.validate = function(instance, schema, options, ctx) {
  if (typeof schema === 'string') {
    schema = this.getSchema(schema);
  }
  return jsonSchemaValidate.call(this, instance, schema, options, ctx);
};
//const parseJson = require('parse-json');
emitter=new events.EventEmitter();

var mqttPort = 1885;
var settings = {};

// Toggle TLS/SSL support. Set to true to enable TLS/SSL using the
// certificate files pointed by `tlsOptions` below. When false the
// original (non-TLS) behaviour is preserved.
var enable_TLS_SSL = true; // change to true to enable TLS/SSL
var enableTLSCertificate = true; // set to true to enable mTLS + per-device certs
var enableACL = true; // set to true to enable ACL enforcement
var enableAttack = true; // set to true to enable replay attack protection
// Restrict TLS to ECDSA P-256 certificates (certs/generate_ecdsa_certs.ps1).
// The device EEPROM layout only fits ECDSA P-256 credentials, so RSA client
// certificates are rejected and the handshake uses ECDHE-ECDSA suites.
var enableECDSA = true;
var ecdsaTlsOptions = {
  minVersion: 'TLSv1.2',
  // TLS 1.2 suites supported by ESP32 mbedTLS and ESP8266 BearSSL, plus the
  // TLS 1.3 suites used by Node.js clients such as testMqtt.
  ciphers: [
    'TLS_AES_128_GCM_SHA256',
    'TLS_AES_256_GCM_SHA384',
    'TLS_CHACHA20_POLY1305_SHA256',
    'ECDHE-ECDSA-AES128-GCM-SHA256',
    'ECDHE-ECDSA-AES256-GCM-SHA384',
    'ECDHE-ECDSA-CHACHA20-POLY1305',
    'ECDHE-ECDSA-AES128-SHA256'
  ].join(':'),
  honorCipherOrder: true,
  ecdhCurve: 'prime256v1',
  sigalgs: 'ecdsa_secp256r1_sha256'
};

var tlsOptions = {
  keyPath: __dirname + '/certs/server.key',
  certPath: __dirname + '/certs/server.crt'
};

// Expose either MQTT or MQTTS on the configured port, never both on one port.
if (enable_TLS_SSL) {
  try {
    // Mosca 2.x loads TLS material from file paths itself.  Supplying
    // `key`/`cert` Buffers here leaves its internal credentials schema
    // without the required keyPath/certPath fields.
    fs.accessSync(tlsOptions.keyPath, fs.constants.R_OK);
    fs.accessSync(tlsOptions.certPath, fs.constants.R_OK);
    settings.secure = {
      port: mqttPort,
      keyPath: tlsOptions.keyPath,
      certPath: tlsOptions.certPath
    };
    console.log('TLS/SSL enabled for MQTT broker on port ' + mqttPort);
  }
  catch (err) {
    console.error('Failed to load TLS/SSL credentials; refusing to start without TLS:', err);
    throw err;
  }
} else {
  settings.port = mqttPort;
}

// Optional: enable mutual TLS and per-device certificate authentication.
// When `enableTLSCertificate` is true the broker will require and verify
// client certificates against the mapping file `mqtt_device_certs.json`.
var tlsOptionsExtended = {
  caPath: __dirname + '/certs/ca.crt',
  deviceCertsPath: __dirname + '/mqtt_device_certs.json',
  // Written by the Broker Registry (registry/registry.js) on revocation.
  revokedPath: __dirname + '/mqtt_revoked.json'
};
var brokerRegistry = require('./registry');
// Certificate renewal service (registry/renewalGateway.js), created in startRegistry().
var certRenewal = null;

// Cloned-identity protection (registry/identityGuard.js, docs/IOT_IDENTITY_CLONING.md):
// - a new connection whose clientId already has an ACTIVE session is refused
//   (the connected session is never kicked out by a newcomer); a session that
//   stopped talking (keepalive x 1.5) may be replaced (device reboot / roaming);
// - duplicates, alternating sessions and challenge-counter regressions raise
//   alerts (web_manager / admin "Danh tính thiết bị");
// - quarantined / compromised identities are refused at connect and renewal.
// Settings: mqtt_identity_guard.json; status: mqtt_identity_state.json.
// Never logs secrets: clientId, remote address, short public fingerprints only.
var identityGuard = brokerRegistry.createIdentityGuard({ brokerDir: __dirname });
// Application challenge-response (anti-replay) on _identity/<clientId>/challenge|response,
// keyed with the client's HMAC key (mqtt_message_auth.json). Off unless enabled per client.
var identityChallenge = brokerRegistry.createChallengeManager({
  guard: identityGuard,
  keyOf: function(clientId) {
    try {
      var keys = brokerRegistry.brokerFiles.readBrokerFiles(__dirname, ['messageAuth']).messageAuth.keys;
      return Object.prototype.hasOwnProperty.call(keys, clientId) ? keys[clientId] : null;
    } catch (err) {
      console.error('Identity challenge: message auth keys not loaded:', err.message);
      return null;
    }
  },
  publish: function(topic, payload) { publishMessage(topic, payload); },
  disconnect: function(clientId, reason) { return moscaSessions.disconnect(clientId, reason); }
});
process.on('exit', function() { identityGuard.flush(); });

function remoteAddressOf(client) {
  var stream = client && client.connection && client.connection.stream;
  return stream && stream.remoteAddress ? String(stream.remoteAddress) : null;
}

if (enableTLSCertificate) {
  try {
    // Ensure secure settings exist (created above when enable_TLS_SSL true)
    settings.secure = settings.secure || {};
    settings.secure.requestCert = true;
    // We will perform custom verification in the authenticate() callback,
    // so avoid automatic rejection by the TLS layer.
    settings.secure.rejectUnauthorized = false;

    // Load CA if present
    try {
      fs.accessSync(tlsOptionsExtended.caPath, fs.constants.R_OK);
      // Mosca expects CA certificate file paths, then reads them while
      // creating the TLS server.
      settings.secure.caPaths = [tlsOptionsExtended.caPath];
    } catch (ex) {
      console.warn('CA file not found at', tlsOptionsExtended.caPath, '- continuing without CA');
    }

    console.log('mTLS per-device certificate authentication enabled');
  } catch (err) {
    console.error('Failed to configure mTLS:', err);
  }
}

// Mosca's legacy `secure` option drops TLS fields when it builds `credentials`.
// Pass the complete TLS options explicitly so the mqtts server requests client certificates.
// Mosca hands `credentials` unchanged to tls.createServer(), so Node TLS
// options (ciphers, ecdhCurve, ...) can be added here.
if (settings.secure) {
  settings.credentials = {
    keyPath: settings.secure.keyPath,
    certPath: settings.secure.certPath
  };
  ['caPaths', 'requestCert', 'rejectUnauthorized', 'secureProtocol'].forEach(function(option) {
    if (Object.prototype.hasOwnProperty.call(settings.secure, option)) {
      settings.credentials[option] = settings.secure[option];
    }
  });
  if (enableECDSA) {
    Object.keys(ecdsaTlsOptions).forEach(function(option) {
      settings.credentials[option] = ecdsaTlsOptions[option];
    });
    console.log('TLS restricted to ECDSA P-256 certificates');
  }
}

function isEcdsaP256(certificate) {
  return Boolean(certificate &&
    (certificate.asn1Curve === 'prime256v1' || certificate.nistCurve === 'P-256'));
}

// Refuse to start with a server certificate the devices cannot use.
if (enableECDSA && settings.secure) {
  var serverCertificate = new crypto.X509Certificate(fs.readFileSync(tlsOptions.certPath));
  var serverKeyDetails = serverCertificate.publicKey.asymmetricKeyDetails || {};
  if (serverCertificate.publicKey.asymmetricKeyType !== 'ec' ||
      serverKeyDetails.namedCurve !== 'prime256v1') {
    throw new Error('enableECDSA requires an ECDSA P-256 server certificate at ' +
      tlsOptions.certPath + ' (run certs/generate_ecdsa_certs.ps1)');
  }
}

// Optional ACL (Access Control List) support

var aclOptions = {
  aclPath: __dirname + '/mqtt_acl.json'
};

var enableClientID = false; // set to true to enable client ID anti-spoofing
var clientIdOptions = {
  clientIdsPath: __dirname + '/mqtt_client_ids.json'
};

var enableMessageAuthentication = false; // set to true to enable message authentication
var messageAuthOptions = {
  authPath: __dirname + '/mqtt_message_auth.json'
};
var usersPath = __dirname + '/mqtt_users.json';
var defaultMessageAuthConfig = {
  scheme: 'hmac-sha256',
  field: 'signature',
  keyField: 'keyId',
  ignoreTopics: [],
  keys: {}
};

var enableBruteForce = false; // set to true to enable brute-force protection
var bruteForceOptions = {
  bruteForcePath: __dirname + '/mqtt_bruteforce.json'
};
var defaultBruteForceConfig = {
  windowSeconds: 300,
  maxFailedAttempts: 5,
  blockDurationSeconds: 900,
  ignoreUsers: []
};
var bruteForceState = {}; // clientId/username -> { failures, firstFailureAt, blockedUntil }
var lastBruteForceCleanup = 0;

var replayOptions = {
  replayPath: __dirname + '/mqtt_replay.json'
};
var defaultReplayConfig = {
  windowSeconds: 60,
  ignoreTopics: [],
  timestampField: 'timestamp',
  nonceField: 'nonce',
  maxSkewSeconds: 300
};
var replayCache = {}; // fingerprint -> timestamp

function readJsonFile(path, callback) {
  fs.readFile(path, 'utf8', function(err, raw) {
    if (err) {
      callback(err);
      return;
    }

    var value;
    try {
      value = JSON.parse(raw);
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('JSON root must be an object');
      }
    } catch (parseError) {
      callback(parseError);
      return;
    }
    callback(null, value);
  });
}

// Helper: match MQTT topic patterns with '+' and '#' wildcards
function topicMatches(pattern, topic) {
  if (typeof pattern !== 'string' || !pattern) return false;
  // Escape regex characters except the MQTT wildcards, then replace those.
  // ('+' must not be escaped first, or "a/+" never matches "a/b".)
  var re = pattern.replace(/[[\]{}()*?.\\^$|]/g, function(m) { return '\\' + m; });
  re = re.replace(/\+/g, '[^/]+');
  re = re.replace(/#/g, '.*');
  re = '^' + re + '$';
  try {
    return new RegExp(re).test(topic);
  } catch (e) {
    return false;
  }
}

var server = new mosca.Server(settings);
server.on('ready', setup);

// thêm funtion check user


function getClientIdentity(client, username) {
  return client && client.id ? client.id : (username || 'unknown');
}

function isBruteForceBlocked(client, username) {
  var id = getClientIdentity(client, username);
  var state = bruteForceState[id];
  return state && state.blockedUntil && Date.now() < state.blockedUntil;
}

function pruneBruteForceState(now, config) {
  if (now - lastBruteForceCleanup < 60000) {
    return;
  }
  lastBruteForceCleanup = now;
  Object.keys(bruteForceState).forEach(function(id) {
    var state = bruteForceState[id];
    var isBlocked = state.blockedUntil && now < state.blockedUntil;
    if (!isBlocked && now - state.firstFailureAt > config.windowSeconds * 1000) {
      delete bruteForceState[id];
    }
  });
}

function resetBruteForceState(client, username) {
  var id = getClientIdentity(client, username);
  delete bruteForceState[id];
}

function recordBruteForceFailure(client, username, config) {
  var id = getClientIdentity(client, username);
  if (config.ignoreUsers.indexOf(id) !== -1 || config.ignoreUsers.indexOf(username) !== -1) {
    return;
  }
  var now = Date.now();
  var state = bruteForceState[id] || { failures: 0, firstFailureAt: now, blockedUntil: 0 };
  if (state.blockedUntil && now < state.blockedUntil) {
    bruteForceState[id] = state;
    return;
  }
  if (now - state.firstFailureAt > config.windowSeconds * 1000) {
    state.failures = 1;
    state.firstFailureAt = now;
  } else {
    state.failures += 1;
  }
  if (state.failures >= config.maxFailedAttempts) {
    state.blockedUntil = now + config.blockDurationSeconds * 1000;
    console.warn('Brute-force protection blocking', id, 'until', new Date(state.blockedUntil).toISOString());
  }
  bruteForceState[id] = state;
}

function loadBruteForceConfig(callback) {
  readJsonFile(bruteForceOptions.bruteForcePath, function(err, value) {
    if (err) {
      console.warn('Brute-force config not loaded:', err.message);
      callback(defaultBruteForceConfig);
      return;
    }

    callback({
      windowSeconds: typeof value.windowSeconds === 'number' ? value.windowSeconds : defaultBruteForceConfig.windowSeconds,
      maxFailedAttempts: typeof value.maxFailedAttempts === 'number' ? value.maxFailedAttempts : defaultBruteForceConfig.maxFailedAttempts,
      blockDurationSeconds: typeof value.blockDurationSeconds === 'number' ? value.blockDurationSeconds : defaultBruteForceConfig.blockDurationSeconds,
      ignoreUsers: Array.isArray(value.ignoreUsers) ? value.ignoreUsers : defaultBruteForceConfig.ignoreUsers
    });
  });
}

function readRevokedCertificates(callback) {
  readJsonFile(tlsOptionsExtended.revokedPath, function(err, value) {
    if (err && err.code !== 'ENOENT') {
      // Fail closed: an unreadable deny list must not let revoked certificates in.
      console.error('Revocation list not loaded:', err.message);
      callback(err);
      return;
    }
    callback(null, brokerRegistry.revokedSet(err ? null : value));
  });
}

function peerCertificateOf(client) {
  var stream = client && client.connection && client.connection.stream;
  return stream && typeof stream.getPeerCertificate === 'function' ? stream.getPeerCertificate(true) : null;
}

function verifyDeviceCertificate(client, identity, callback) {
  if (!identity) {
    callback(false);
    return;
  }

  readJsonFile(tlsOptionsExtended.deviceCertsPath, function(err, value) {
    if (err) {
      console.error('Device cert mapping not loaded:', err.message);
      callback(false);
      return;
    }
    readRevokedCertificates(function(revokedErr, revoked) {
      if (revokedErr) {
        callback(false);
        return;
      }
      var device = Array.isArray(value.devices) && value.devices.find(function(item) {
        return item && item.clientId === identity;
      });
      var peer = peerCertificateOf(client);
      if (enableECDSA && peer && !isEcdsaP256(peer)) {
        console.warn('mTLS authentication failed for', identity, '- client certificate is not ECDSA P-256');
        callback(false);
        return;
      }
      // certPolicy: current fingerprint, previous one during a rotation grace
      // period, never a revoked certificate.
      var verdict = brokerRegistry.evaluatePeer({
        entry: device,
        revoked: revoked,
        peer: peer && peer.raw ? { fingerprint256: peer.fingerprint256, subjectCN: peer.subject && peer.subject.CN } : null
      });
      if (!verdict.ok) {
        console.warn('mTLS authentication failed for', identity, '(' + verdict.reason + ') peer fingerprint:', peer && peer.fingerprint256);
      } else if (certRenewal && peer && peer.fingerprint256) {
        // A client that connects with its renewed certificate has switched: its
        // predecessor (kept for the grace period) is retired now.
        certRenewal.onAuthenticated({
          clientId: identity,
          fingerprint256: String(peer.fingerprint256).toUpperCase(),
          notAfter: peer.valid_to ? new Date(peer.valid_to).toISOString() : null,
          reason: verdict.reason
        });
      }
      callback(verdict.ok);
    });
  });
}

function verifyUsernamePassword(username, password, callback) {
  readJsonFile(usersPath, function(err, value) {
    if (err) {
      console.error('Error loading mqtt_users.json:', err.message);
      callback(false);
      return;
    }

    var users = Array.isArray(value.users) ? value.users : [];
    callback(users.some(function(item) {
      return item && item.username === username && item.password === password;
    }));
  });
}

function verifyClientIdentity(client, username, password, callback) {
  if (!enableClientID) {
    var identity = client && (client.id || username);
    if (enableTLSCertificate) {
      verifyDeviceCertificate(client, identity, callback);
    } else {
      verifyUsernamePassword(username, password, callback);
    }
    return;
  }

  var clientId = client && client.id;
  readJsonFile(clientIdOptions.clientIdsPath, function(err, value) {
    if (err) {
      console.error('Client ID mapping not loaded:', err.message);
      callback(false);
      return;
    }

    var clientRecord = Array.isArray(value.clients) && value.clients.find(function(item) {
      return item && item.clientId === clientId;
    });
    if (!clientId || !clientRecord) {
      console.warn('Client ID validation failed: unknown clientId', clientId);
      callback(false);
      return;
    }

    if (clientRecord.username && username && clientRecord.username !== username) {
      console.warn('Client ID validation failed: username mismatch for', clientId, 'expected', clientRecord.username, 'got', username);
      callback(false);
      return;
    }

    if (enableTLSCertificate) {
      verifyDeviceCertificate(client, clientId, callback);
    } else {
      verifyUsernamePassword(username, password, callback);
    }
  });
}

var authenticate = function(client, username, password, callback) {
  var pwd = password ? password.toString() : '';
  var clientIdentity = getClientIdentity(client, username);

  function finishAuthentication(authorized, bruteForceConfig) {
    if (enableBruteForce) {
      if (authorized) {
        resetBruteForceState(client, username);
      } else {
        recordBruteForceFailure(client, username, bruteForceConfig);
      }
    }
    if (!authorized || !client || !client.id) {
      callback(null, authorized);
      return;
    }
    // Credentials are valid: now the identity policy. A refusal here (duplicate
    // of an active session, quarantined identity) is not a brute-force failure.
    var peer = peerCertificateOf(client);
    var decision = identityGuard.checkConnect({
      clientId: client.id,
      remote: remoteAddressOf(client),
      fingerprint256: peer && peer.fingerprint256 ? peer.fingerprint256 : null
    });
    if (!decision.allow) {
      console.warn('Connection refused for', client.id, '(' + decision.reason + ')');
    }
    callback(null, decision.allow);
  }

  function checkCredentials(bruteForceConfig) {
    if (enableBruteForce) {
      pruneBruteForceState(Date.now(), bruteForceConfig);
    }
    if (enableBruteForce && isBruteForceBlocked(client, username)) {
      console.warn('Authentication denied by brute-force protection for', clientIdentity);
      callback(null, false);
      return;
    }
    verifyClientIdentity(client, username, pwd, function(authorized) {
      finishAuthentication(authorized, bruteForceConfig);
    });
  }

  if (enableBruteForce) {
    loadBruteForceConfig(checkCredentials);
  } else {
    checkCredentials(defaultBruteForceConfig);
  }
}


function publishMessage(topicData,payloadData) {
  var packet = {
    topic: topicData,
    payload: payloadData,
    qos: 1,
    retain: false,
  };
  server.publish(packet, function() {
    //console.log('MQTT broker message sent');
  });
}

function parsePayloadMetadata(payload) {
  var payloadText = typeof payload === 'string' ? payload : (payload ? payload.toString('utf8') : '');
  try {
    return { data: JSON.parse(payloadText), raw: payloadText };
  } catch (e) {
    return { data: null, raw: payloadText };
  }
}

function canonicalizePayloadValue(value) {
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalizePayloadValue).join(',') + ']';
  }
  if (value && typeof value === 'object') {
    var keys = Object.keys(value).sort();
    return '{' + keys.map(function(key) {
      return JSON.stringify(key) + ':' + canonicalizePayloadValue(value[key]);
    }).join(',') + '}';
  }
  return JSON.stringify(value);
}

function normalizeSignature(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/^0x/i, '').replace(/^sha256:/i, '').toLowerCase();
}

function verifyMessageAuthentication(client, topic, payload, config) {
  if (config.ignoreTopics.indexOf(topic) !== -1) {
    return true;
  }

  var metadata = parsePayloadMetadata(payload);
  if (!metadata.data || typeof metadata.data !== 'object') {
    return false;
  }

  var body = Object.assign({}, metadata.data);
  var signature = body[config.field];
  if (!signature) {
    return false;
  }

  delete body[config.field];
  if (config.keyField) {
    delete body[config.keyField];
  }

  var secret = null;
  var keyId = config.keyField && metadata.data[config.keyField];
  if (keyId && config.keys[keyId]) {
    secret = config.keys[keyId];
  }
  if (!secret && client && client.id && config.keys[client.id]) {
    secret = config.keys[client.id];
  }
  if (!secret && client && client.user && config.keys[client.user]) {
    secret = config.keys[client.user];
  }

  if (!secret) {
    return false;
  }

  var canonical = canonicalizePayloadValue(body);
  var expected;
  switch (config.scheme.toLowerCase()) {
    case 'hmac-sha256':
      expected = crypto.createHmac('sha256', secret).update(canonical).digest('hex');
      break;
    default:
      console.warn('Unsupported message authentication scheme', config.scheme);
      return false;
  }

  return normalizeSignature(signature) === expected;
}

function loadMessageAuthConfig(callback) {
  readJsonFile(messageAuthOptions.authPath, function(err, value) {
    if (err) {
      console.error('Message auth config not loaded:', err.message);
      callback(err);
      return;
    }

    callback(null, {
      scheme: typeof value.scheme === 'string' ? value.scheme : defaultMessageAuthConfig.scheme,
      field: typeof value.field === 'string' ? value.field : defaultMessageAuthConfig.field,
      keyField: typeof value.keyField === 'string' ? value.keyField : defaultMessageAuthConfig.keyField,
      ignoreTopics: Array.isArray(value.ignoreTopics) ? value.ignoreTopics : defaultMessageAuthConfig.ignoreTopics,
      keys: value.keys && typeof value.keys === 'object' && !Array.isArray(value.keys) ? value.keys : defaultMessageAuthConfig.keys
    });
  });
}

function loadReplayConfig(callback) {
  readJsonFile(replayOptions.replayPath, function(err, value) {
    if (err) {
      console.warn('Replay config not loaded:', err.message);
      callback(defaultReplayConfig);
      return;
    }

    callback({
      windowSeconds: typeof value.windowSeconds === 'number' ? value.windowSeconds : defaultReplayConfig.windowSeconds,
      ignoreTopics: Array.isArray(value.ignoreTopics) ? value.ignoreTopics : defaultReplayConfig.ignoreTopics,
      timestampField: typeof value.timestampField === 'string' ? value.timestampField : defaultReplayConfig.timestampField,
      nonceField: typeof value.nonceField === 'string' ? value.nonceField : defaultReplayConfig.nonceField,
      maxSkewSeconds: typeof value.maxSkewSeconds === 'number' ? value.maxSkewSeconds : defaultReplayConfig.maxSkewSeconds
    });
  });
}

function getAclEntry(value, identity) {
  var entry = null;
  if (!Array.isArray(value.rules)) {
    return entry;
  }

  value.rules.forEach(function(rule) {
    if (rule && (rule.clientId === identity || rule.username === identity)) {
      entry = {
        publish: Array.isArray(rule.publish) ? rule.publish : [],
        subscribe: Array.isArray(rule.subscribe) ? rule.subscribe : []
      };
    }
  });
  return entry;
}

function authorizeTopic(client, topic, action, callback) {
  if (!enableACL) {
    callback(null, action === 'publish' ? client.user : client.user == topic.split('/')[1]);
    return;
  }

  readJsonFile(aclOptions.aclPath, function(err, value) {
    if (err) {
      console.error('ACL file not loaded:', err.message);
      callback(null, false);
      return;
    }

    var identity = client && (client.id || client.user);
    var entry = identity && getAclEntry(value, identity);
    var patterns = entry && entry[action];
    var allowed = Array.isArray(patterns) && patterns.some(function(pattern) {
      return topicMatches(pattern, topic);
    });
    callback(null, allowed);
  });
}

var lastReplayCacheCleanup = 0;
function pruneReplayCache(now, windowSeconds) {
  if (now - lastReplayCacheCleanup < 60000) {
    return;
  }
  lastReplayCacheCleanup = now;
  Object.keys(replayCache).forEach(function(fingerprint) {
    if (now - replayCache[fingerprint] >= windowSeconds * 1000) {
      delete replayCache[fingerprint];
    }
  });
}

function verifyReplayProtection(client, topic, payload, config) {
  var id = client.id || client.user || 'unknown';
  var metadata = parsePayloadMetadata(payload);
  var now = Date.now();
  var fingerprint;

  if (metadata.data && typeof metadata.data === 'object') {
    var timestamp = metadata.data[config.timestampField];
    var nonce = metadata.data[config.nonceField];

    if (timestamp == null || nonce == null) {
      console.warn('Replay attack payload missing timestamp or nonce for', id, 'topic', topic);
      return false;
    }

    var messageTime = Number(timestamp);
    if (Number.isNaN(messageTime)) {
      var parsed = Date.parse(timestamp);
      if (!Number.isNaN(parsed)) {
        messageTime = parsed;
      }
    }

    if (Number.isNaN(messageTime)) {
      console.warn('Replay attack invalid timestamp for', id, 'topic', topic, 'value:', timestamp);
      return false;
    }

    if (Math.abs(now - messageTime) > config.maxSkewSeconds * 1000) {
      console.warn('Replay attack timestamp out of skew for', id, 'topic', topic, 'timestamp:', timestamp);
      return false;
    }

    fingerprint = id + '|' + topic + '|' + nonce;
  } else {
    fingerprint = id + '|' + topic + '|' + crypto.createHash('sha256').update(metadata.raw).digest('hex');
  }

  pruneReplayCache(now, config.windowSeconds);
  if (replayCache[fingerprint] && now - replayCache[fingerprint] < config.windowSeconds * 1000) {
    console.warn('Replay attack blocked for', id, 'topic', topic);
    return false;
  }
  if (config.ignoreTopics.indexOf(topic) === -1) {
    replayCache[fingerprint] = now;
  }
  return true;
}

// _identity/<clientId>/... topics belong to the broker: a client may only answer
// its own challenge; the answer is consumed here and never forwarded.
function handleIdentityPublish(client, idTopic, payload, callback) {
  if (idTopic.invalid || !client || idTopic.clientId !== client.id || idTopic.kind !== 'response') {
    console.warn('Identity topic publish refused for', client && client.id);
    callback(null, false);
    return;
  }
  identityChallenge.handleResponse(client.id, client.identitySessionId, payload, { remote: remoteAddressOf(client) });
  callback(null, true);
}

var authorizePublish = function(client, topic, payload, callback) {
  var idTopic = identityChallenge.parseTopic(topic);
  if (idTopic) {
    handleIdentityPublish(client, idTopic, payload, callback);
    return;
  }
  function authorizeReplay() {
    if (!enableAttack || !client || !topic) {
      authorizeTopic(client, topic, 'publish', callback);
      return;
    }
    loadReplayConfig(function(config) {
      if (!verifyReplayProtection(client, topic, payload, config)) {
        callback(null, false);
        return;
      }
      authorizeTopic(client, topic, 'publish', callback);
    });
  }

  if (!enableMessageAuthentication || !client || !topic) {
    authorizeReplay();
    return;
  }

  loadMessageAuthConfig(function(err, config) {
    if (err) {
      callback(null, false);
      return;
    }
    try {
      if (!verifyMessageAuthentication(client, topic, payload, config)) {
        console.warn('Message authentication failed for', client.id || client.user, 'topic', topic);
        callback(null, false);
        return;
      }
      authorizeReplay();
    } catch (ex) {
      console.error('Message authentication error:', ex);
      callback(null, false);
    }
  });
};

var authorizeSubscribe = function(client, topic, callback) {
  var idTopic = identityChallenge.parseTopic(topic);
  if (idTopic) {
    callback(null, Boolean(client && !idTopic.invalid && idTopic.kind === 'challenge' && idTopic.clientId === client.id));
    return;
  }
  authorizeTopic(client, topic, 'subscribe', callback);
};

// User accounts ("acc_<account>", rules written by web_manager device sharing):
// re-check the subscribe ACL on every delivery, so a revoked share stops at once
// instead of at the next reconnect. Devices and services are not re-checked
// (their rules do not change at runtime and this costs one ACL read per message).
var authorizeForward = function(client, packet, callback) {
  // Identity challenges reach only their client (also through '#' subscriptions); answers reach nobody.
  var idTopic = identityChallenge.parseTopic(packet && packet.topic);
  if (idTopic) {
    callback(null, Boolean(client && !idTopic.invalid && idTopic.kind === 'challenge' && idTopic.clientId === client.id));
    return;
  }
  var identity = client && (client.id || client.user);
  if (!enableACL || typeof identity !== 'string' || identity.indexOf('acc_') !== 0) {
    callback(null, true);
    return;
  }
  authorizeTopic(client, packet.topic, 'subscribe', callback);
};


// Packets that prove a session is alive (a half-open session stops sending them).
var ACTIVITY_PACKETS = ['pingreq', 'publish', 'subscribe', 'unsubscribe', 'puback', 'pubrec', 'pubrel', 'pubcomp'];

server.on('clientConnected', function(client) {
  if (!client || !client.id) return;
  var sessionId = crypto.randomBytes(8).toString('hex');
  client.identitySessionId = sessionId;
  var peer = peerCertificateOf(client);
  identityGuard.sessionOpened({
    clientId: client.id,
    sessionId: sessionId,
    keepalive: client.keepalive,
    remote: remoteAddressOf(client),
    fingerprint256: peer && peer.fingerprint256 ? peer.fingerprint256 : null
  });
  var connection = client.connection;
  if (connection && typeof connection.on === 'function') {
    var touch = function() { identityGuard.activity(client.id, sessionId); };
    ACTIVITY_PACKETS.forEach(function(name) { connection.on(name, touch); });
  }
  identityChallenge.onConnected(client.id, sessionId);
});

server.on('clientDisconnected', function(client) {
  if (!client || !client.id) return;
  identityGuard.sessionClosed(client.id, client.identitySessionId, 'disconnected');
  identityChallenge.onDisconnected(client.id, client.identitySessionId);
});

server.on('subscribed', function(topic, client) {
  if (client && client.id) identityChallenge.onSubscribed(client.id, topic);
});

// fired when a message is received
server.on('published', function(packet, client) {
  try{
   // var stringBuf = packet.payload.toString('utf-8');
   // console.log(stringBuf);
   
  }
  catch (ex){
  //  console.log(ex);
  }
});


emitter.on('error', function(error) {
   // console.log('client connected', error);
});

// fired when the mqtt server is ready
function setup() {
 // console.log('Mosca server is up and running');
   server.authenticate = authenticate;
   server.authorizePublish = authorizePublish;
   server.authorizeSubscribe = authorizeSubscribe;
   server.authorizeForward = authorizeForward;
   startRegistry();
}

// Live sessions for the Broker Registry: revocation and certificate rotation
// close them (Mosca keeps connected clients in server.clients by clientId).
var moscaSessions = {
  list: function() {
    var clients = server.clients || {};
    return Object.keys(clients).map(function(id) {
      var peer = peerCertificateOf(clients[id]);
      return {
        clientId: id,
        fingerprint256: peer && peer.fingerprint256 ? peer.fingerprint256 : null,
        subjectCN: peer && peer.subject ? peer.subject.CN : null,
        remote: remoteAddressOf(clients[id])
      };
    });
  },
  disconnect: function(clientId, reason) {
    var client = server.clients && server.clients[clientId];
    if (!client || typeof client.close !== 'function') return 0;
    console.warn('Disconnecting MQTT session', clientId, '(' + reason + ')');
    client.close(function() {}, reason);
    return 1;
  }
};

// BROKER_REGISTRY_PORT enables the HTTPS + mTLS registry API (registry/api.js);
// the sweep also applies changes made by another process (expired rotation
// grace periods, revocations) to sessions that are already connected.
// BROKER_RENEWAL_PORT enables the certificate renewal gateway (registry/renewalGateway.js).
function startRegistry() {
  var registry = brokerRegistry.createRegistry({ brokerDir: __dirname, sessions: moscaSessions, identity: identityGuard });
  identityGuard.bindRegistry(registry);
  identityGuard.bindSessions(moscaSessions);
  try {
    certRenewal = brokerRegistry.startRenewalFromEnv({ registry: registry, brokerDir: __dirname }).service;
  } catch (err) {
    console.error('Certificate renewal gateway not started:', err.message);
    certRenewal = brokerRegistry.createRenewalService({ registry: registry, brokerDir: __dirname, pki: null });
  }
  try {
    brokerRegistry.startFromEnv({ registry: registry, brokerDir: __dirname, renewal: certRenewal, identity: identityGuard });
  } catch (err) {
    console.error('Broker Registry API not started:', err.message);
  }
  var sweepMs = Number(process.env.BROKER_SESSION_SWEEP_MS || 30000);
  // The sweep also closes sessions of identities quarantined / compromised by another process.
  if (sweepMs > 0) {
    setInterval(function() {
      try {
        if (enableTLSCertificate) certRenewal.sweep();
        registry.sweepSessions();
      } catch (err) {
        console.error('Session sweep failed:', err.message);
      }
    }, sweepMs).unref();
  }
}

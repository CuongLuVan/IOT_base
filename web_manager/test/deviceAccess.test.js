'use strict';
// Items 3 and 10: pairing, ownership, sharing, revoke, transfer and the broker ACL of user accounts.
// Runs the real migration on in-memory SQLite (devDependency better-sqlite3).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const knexFactory = require('knex');
const migration = require('../server/migrations/20261217100000_device_access.js');
const policy = require('../server/services/deviceAccess/policy.js');
const { createRegistry } = require('../../mqttBroker/registry');
const { createDeviceAccessService } = require('../server/services/deviceAccess/deviceAccessService.js');

const silent = { warn() {}, info() {}, error() {} };

// The account ACL goes through the Broker Registry (in-process here; HTTPS + mTLS
// in production, services/deviceAccess/index.js syncBroker).
const ACCOUNT_RULE_SOURCE = 'web_manager/device_access';
function syncAccountRule(dir, clientId, account, rule) {
  return createRegistry({ brokerDir: dir, log: silent }).updateAcl(clientId, {
    publish: rule.publish, subscribe: rule.subscribe, mode: 'replace',
    source: ACCOUNT_RULE_SOURCE, ownedSource: true, meta: { account, devices: rule.devices },
  });
}

async function db() {
  const k = knexFactory({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true, pool: { min: 1, max: 1 } });
  // mqtt_microservice comes from web_manager/Sql (no migration); minimal columns used here.
  await k.schema.createTable('mqtt_microservice', (t) => {
    t.increments('mqtt_microservice_id');
    ['content', 'mqtt_pub', 'mqtt_sub', 'mqtt_user', 'mqtt_pass', 'mqtt_id'].forEach((c) => t.string(c, 40));
    t.timestamp('created_at'); t.timestamp('updated_at'); t.integer('id_created'); t.integer('id_updated');
    t.integer('deleteflag').defaultTo(0); t.integer('oldid');
  });
  await migration.up(k);
  return k;
}

function brokerDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-'));
  const write = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  write('mqtt_acl.json', { rules: [{ clientId: 'dev1', publish: ['pub_c/dev1'], subscribe: ['sub_c/dev1'] }, { clientId: 'web_manager', publish: ['sub_c/+'], subscribe: ['pub_c/+'] }] });
  write('mqtt_client_ids.json', { clients: [] });
  write('mqtt_device_certs.json', { devices: [] });
  write('mqtt_users.json', { users: [] });
  write('mqtt_message_auth.json', { keys: {} });
  return dir;
}
const readAcl = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'mqtt_acl.json'), 'utf8'));

async function rig({ verify } = {}) {
  const k = await db();
  const dir = brokerDir();
  const verified = [];
  const svc = createDeviceAccessService({
    db: k,
    log: silent,
    verifyDevice: verify || (async (d) => {
      verified.push(d);
      if (d.mqtt_pass !== 'devpass') { const e = new Error('sai mật khẩu'); e.status = 403; throw e; }
    }),
    syncBroker: async (account, rule) => syncAccountRule(dir, policy.accountClientId(account), account, rule),
  });
  return { k, dir, svc, verified };
}

const PAIR = { mqtt_id: 'dev1', mqtt_pub: 'pub_c/dev1', mqtt_sub: 'sub_c/dev1', mqtt_pass: 'devpass', content: 'Ổ cắm phòng khách' };

test('policy: roles, invite / revoke rules, account rule topics', () => {
  assert.equal(policy.accountClientId('customer_5'), 'acc_customer_5');
  assert.throws(() => policy.accountClientId('root'));
  assert.ok(policy.canInvite('owner', 'manager'));
  assert.ok(policy.canInvite('manager', 'control'));
  assert.ok(!policy.canInvite('manager', 'manager'));
  assert.ok(!policy.canInvite('control', 'view'));
  assert.ok(!policy.canRevoke('manager', 'manager', false));
  assert.ok(policy.canRevoke('control', 'control', true));
  assert.ok(!policy.canRevoke('owner', 'owner', true));
  const rule = policy.buildAccountRule([
    { mqtt_microservice_id: 2, role: 'view', mqtt_pub: 'pub_c/b', mqtt_sub: 'sub_c/b', mqtt_id: 'b' },
    { mqtt_microservice_id: 1, role: 'control', mqtt_pub: 'pub_c/a', mqtt_sub: 'sub_c/a', mqtt_id: 'a' },
  ]);
  assert.deepEqual(rule.subscribe, ['pub_c/a', 'pub_c/b']);
  assert.deepEqual(rule.publish, ['sub_c/a']);
  assert.deepEqual(rule.devices.map((d) => d.mqtt_microservice_id), [1, 2]);
});

test('broker registry: account rule written, replaced, removed; foreign rule never overwritten', () => {
  const dir = brokerDir();
  syncAccountRule(dir, 'acc_customer_1', 'customer_1', { publish: ['sub_c/dev1'], subscribe: ['pub_c/dev1'], devices: [] });
  let acl = readAcl(dir);
  assert.equal(acl.rules.length, 3);
  assert.equal(acl.rules[2].source, ACCOUNT_RULE_SOURCE);
  syncAccountRule(dir, 'acc_customer_1', 'customer_1', { publish: [], subscribe: ['pub_c/dev1'], devices: [] });
  acl = readAcl(dir);
  assert.equal(acl.rules.filter((r) => r.clientId === 'acc_customer_1').length, 1, 'one rule per account (broker uses the last match)');
  assert.deepEqual(acl.rules[2].publish, []);
  syncAccountRule(dir, 'acc_customer_1', 'customer_1', { publish: [], subscribe: [], devices: [] });
  assert.equal(readAcl(dir).rules.length, 2);
  assert.throws(() => syncAccountRule(dir, 'dev1', 'customer_1', { publish: ['x'], subscribe: [], devices: [] }), /not managed/);
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')).length, 0);
});

test('pairing: proof by device reply, wrong password / offline refused, owner ACL written', async () => {
  const { k, dir, svc } = await rig();
  try {
    await assert.rejects(svc.pair('customer_1', 1, { ...PAIR, mqtt_pass: 'guess' }), (e) => e.status === 403 && e.code === 'wrong_device_password');
    assert.equal((await k('mqtt_microservice')).length, 0, 'nothing registered without proof');
    const r = await svc.pair('customer_1', 1, PAIR);
    assert.equal(r.role, 'owner');
    assert.equal(r.broker.synced, true);
    const rule = readAcl(dir).rules.find((x) => x.clientId === 'acc_customer_1');
    assert.deepEqual(rule.subscribe, ['pub_c/dev1']);
    assert.deepEqual(rule.publish, ['sub_c/dev1']);
    // another account cannot claim it, even with the password
    await assert.rejects(svc.pair('customer_2', 2, PAIR), (e) => e.status === 409);
    const pairings = await k('device_pairings').orderBy('device_pairing_id');
    assert.deepEqual(pairings.map((p) => p.status), ['failed', 'confirmed']);
  } finally { await k.destroy(); }

  const offline = await rig({ verify: async () => { const e = new Error('timeout'); e.status = 504; throw e; } });
  try {
    await assert.rejects(offline.svc.pair('customer_1', 1, PAIR), (e) => e.status === 504 && e.code === 'device_not_responding');
  } finally { await offline.k.destroy(); }
});

test('invite (view / control), accept, members, revoke -> ACL follows', async () => {
  const { k, dir, svc } = await rig();
  try {
    const { mqtt_microservice_id: id } = await svc.pair('customer_1', 1, PAIR);
    const viewInv = await svc.invite('customer_1', id, { role: 'view', invitee_hint: 'b@example.com' });
    assert.ok(viewInv.token.length >= 32);
    const stored = await k('device_invitations').first();
    assert.notEqual(stored.token_hash, viewInv.token, 'only the hash is stored');
    const acc = await svc.accept('customer_2', viewInv.token);
    assert.equal(acc.role, 'view');
    let rule = readAcl(dir).rules.find((x) => x.clientId === 'acc_customer_2');
    assert.deepEqual(rule.subscribe, ['pub_c/dev1']);
    assert.deepEqual(rule.publish, [], 'view: subscribe only');
    await assert.rejects(svc.accept('customer_3', viewInv.token), (e) => e.code === 'invalid_invitation');

    // view member cannot invite; upgrade to control via a new invitation
    await assert.rejects(svc.invite('customer_2', id, { role: 'view' }), (e) => e.status === 403);
    const ctl = await svc.invite('customer_1', id, { role: 'control' });
    assert.equal((await svc.accept('customer_2', ctl.token)).role, 'control');
    rule = readAcl(dir).rules.find((x) => x.clientId === 'acc_customer_2');
    assert.deepEqual(rule.publish, ['sub_c/dev1']);
    assert.equal((await svc.listAccessible('customer_2'))[0].role, 'control');

    const m = await svc.members('customer_1', id);
    assert.deepEqual(m.members.map((x) => [x.account_key, x.role]), [['customer_1', 'owner'], ['customer_2', 'control']]);
    await assert.rejects(svc.members('customer_2', id), (e) => e.status === 403);

    const rv = await svc.revoke('customer_1', id, 'customer_2');
    assert.equal(rv.broker.synced, true);
    assert.equal(readAcl(dir).rules.find((x) => x.clientId === 'acc_customer_2'), undefined, 'rule removed');
    assert.equal((await svc.listAccessible('customer_2')).length, 0);
    await assert.rejects(svc.revoke('customer_1', id, 'customer_1'), (e) => e.status === 403);
  } finally { await k.destroy(); }
});

test('expired invitation, inviter lost rights, manager limits', async () => {
  let clock = new Date('2026-12-17T00:00:00Z');
  const k = await db();
  const dir = brokerDir();
  const svc = createDeviceAccessService({
    db: k, log: silent, now: () => clock, verifyDevice: async () => {},
    syncBroker: async (a, rule) => syncAccountRule(dir, policy.accountClientId(a), a, rule),
  });
  try {
    const { mqtt_microservice_id: id } = await svc.pair('customer_1', 1, PAIR);
    const late = await svc.invite('customer_1', id, { role: 'view', ttl_days: 1 });
    clock = new Date('2026-12-19T00:00:00Z');
    await assert.rejects(svc.accept('customer_2', late.token), (e) => e.status === 410);
    const mgr = await svc.invite('customer_1', id, { role: 'manager' });
    await svc.accept('customer_2', mgr.token);
    await assert.rejects(svc.invite('customer_2', id, { role: 'manager' }), (e) => e.status === 403);
    await assert.rejects(svc.invite('customer_2', id, { role: 'owner' }), (e) => e.status === 403);
    const byMgr = await svc.invite('customer_2', id, { role: 'control' });
    await svc.revoke('customer_1', id, 'customer_2');
    await assert.rejects(svc.accept('customer_3', byMgr.token), (e) => e.code === 'inviter_lost_rights');
  } finally { await k.destroy(); }
});

test('transfer ownership: new owner in mqtt_microservice, old owner loses access, shares kept, ACL of both updated', async () => {
  const { k, dir, svc } = await rig();
  try {
    const { mqtt_microservice_id: id } = await svc.pair('customer_1', 1, PAIR);
    const v = await svc.invite('customer_1', id, { role: 'view' });
    await svc.accept('customer_3', v.token);
    const pending = await svc.invite('customer_1', id, { role: 'control' });
    const t = await svc.invite('customer_1', id, { role: 'owner' });
    const r = await svc.accept('customer_2', t.token);
    assert.equal(r.transferred_from, 'customer_1');
    assert.equal((await k('mqtt_microservice').first()).mqtt_user, 'customer_2');
    assert.equal(await svc.roleOf('customer_1', await svc.device(id)), null);
    assert.equal(await svc.roleOf('customer_3', await svc.device(id)), 'view');
    const acl = readAcl(dir);
    assert.equal(acl.rules.find((x) => x.clientId === 'acc_customer_1'), undefined);
    assert.deepEqual(acl.rules.find((x) => x.clientId === 'acc_customer_2').publish, ['sub_c/dev1']);
    await assert.rejects(svc.accept('customer_4', pending.token), (e) => e.code === 'invalid_invitation', 'old owner invitations cancelled');
    // device deleted by the new owner: every share dropped
    await k('mqtt_microservice').where({ mqtt_microservice_id: id }).update({ deleteflag: 1 });
    await svc.onDeviceDeleted(id, 'customer_2');
    const after = readAcl(dir);
    assert.equal(after.rules.filter((x) => x.clientId && x.clientId.startsWith('acc_')).length, 0);
  } finally { await k.destroy(); }
});

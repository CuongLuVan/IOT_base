'use strict';
// Item 7: power readings -> kWh, cost (tiered / flat / time-of-use), anomaly alerts.
// Server-side only: no metering hardware exists yet, readings here are test data.
const test = require('node:test');
const assert = require('node:assert/strict');
const knexFactory = require('knex');
const migration = require('../server/migrations/20261217100000_device_access.js');
const { parsePower, energyDelta, detectAnomalies } = require('../server/services/energy/energyCalc.js');
const { validateTariff, tieredCost, costOf, DEFAULT_TARIFF } = require('../server/services/energy/tariff.js');
const { createEnergyService, localStart } = require('../server/services/energy/energyService.js');

const silent = { warn() {}, info() {}, error() {} };

async function db() {
  const k = knexFactory({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true, pool: { min: 1, max: 1 } });
  await k.schema.createTable('mqtt_microservice', (t) => {
    t.increments('mqtt_microservice_id');
    ['mqtt_pub', 'mqtt_sub', 'mqtt_user'].forEach((c) => t.string(c, 40));
    t.integer('deleteflag').defaultTo(0);
  });
  await migration.up(k);
  return k;
}

test('parsePower: limits, derived power, rejects empty', () => {
  assert.deepEqual(parsePower({ v: 230, a: 2, pf: 0.5 }).w, 230);
  assert.equal(parsePower({ v: 900, a: 1 }), null);            // v out of range, no w, no kwh
  assert.equal(parsePower({ w: -5 }), null);
  assert.equal(parsePower({ kwh: 1.5 }).kwh, 1.5);
  assert.equal(parsePower(null), null);
});

test('energyDelta: meter counter, reset, integration, gaps', () => {
  const t0 = 1_000_000;
  assert.equal(energyDelta(null, { recordedAt: t0, w: 100, kwh: null }).deltaKwh, 0);
  const m = energyDelta({ recordedAt: t0, power: 100, meterKwh: 10 }, { recordedAt: t0 + 60000, w: 100, kwh: 10.002 });
  assert.equal(m.source, 'meter');
  assert.ok(Math.abs(m.deltaKwh - 0.002) < 1e-9);
  assert.equal(energyDelta({ recordedAt: t0, power: 100, meterKwh: 10 }, { recordedAt: t0 + 60000, w: 100, kwh: 0.1 }).counterReset, true);
  assert.equal(energyDelta({ recordedAt: t0, power: 100, meterKwh: 10 }, { recordedAt: t0 + 60000, w: 100, kwh: 500 }).counterReset, true);
  // 1 kW for 1 hour trapezoid = 1 kWh (gap limit raised)
  const i = energyDelta({ recordedAt: t0, power: 1000, meterKwh: null }, { recordedAt: t0 + 3600000, w: 1000, kwh: null }, { maxGapS: 7200 });
  assert.ok(Math.abs(i.deltaKwh - 1) < 1e-9);
  // gap longer than maxGapS: nothing invented
  assert.equal(energyDelta({ recordedAt: t0, power: 1000 }, { recordedAt: t0 + 3600000, w: 1000, kwh: null }).deltaKwh, 0);
});

test('detectAnomalies: thresholds and spike', () => {
  const s = { max_power_w: 2000, max_current: 10, min_voltage: 200, max_voltage: 250, daily_kwh_limit: 5 };
  const kinds = detectAnomalies({ v: 190, a: 12, w: 2300, pf: 1, hz: 50, kwh: null }, s, { todayKwh: 6 }).map((a) => a.kind).sort();
  assert.deepEqual(kinds, ['daily_limit', 'over_current', 'over_power', 'under_voltage']);
  const window = Array.from({ length: 30 }, (_, n) => 200 + (n % 3));
  assert.deepEqual(detectAnomalies({ v: 230, a: 5, w: 1200, pf: 1, hz: 50, kwh: null }, {}, { recentPowers: window }).map((a) => a.kind), ['spike']);
  assert.equal(detectAnomalies({ v: 230, a: 1, w: 210, pf: 1, hz: 50, kwh: null }, {}, { recentPowers: window }).length, 0);
});

test('tariff: validation and tiered / tou cost', () => {
  assert.throws(() => validateTariff({ type: 'tiered', tiers: [{ upTo: 50, price: 1 }, { upTo: 40, price: 2 }, { upTo: null, price: 3 }] }));
  assert.throws(() => validateTariff({ type: 'flat', price: -1 }));
  const t = validateTariff({ type: 'tiered', vatPct: 10, tiers: [{ upTo: 50, price: 1000 }, { upTo: 100, price: 2000 }, { upTo: null, price: 3000 }] });
  assert.equal(tieredCost(t.tiers, 0, 120), 50 * 1000 + 50 * 2000 + 20 * 3000);
  assert.equal(tieredCost(t.tiers, 40, 20), 10 * 1000 + 10 * 2000);
  // two months: tiers restart
  const c = costOf(t, [{ deltaKwh: 60, monthKey: '2026-11' }, { deltaKwh: 60, monthKey: '2026-12' }]);
  assert.equal(c.cost, 2 * (50 * 1000 + 10 * 2000));
  assert.equal(c.costWithVat, c.cost * 1.1);
  const tou = validateTariff({ type: 'tou', defaultPrice: 2000, periods: [{ from: '22:00', to: '04:00', price: 1000 }] });
  assert.equal(costOf(tou, [{ deltaKwh: 1, localMinute: 23 * 60 }, { deltaKwh: 1, localMinute: 3 * 60 }, { deltaKwh: 1, localMinute: 12 * 60 }]).cost, 4000);
  assert.equal(validateTariff(DEFAULT_TARIFF).tiers.length, 6);
});

test('localStart: Asia/Ho_Chi_Minh day and month boundaries', () => {
  const at = new Date('2026-12-17T20:30:00Z');                 // 18/12 03:30 local
  assert.equal(localStart(at, 'Asia/Ho_Chi_Minh', 'day').toISOString(), '2026-12-17T17:00:00.000Z');
  assert.equal(localStart(at, 'Asia/Ho_Chi_Minh', 'month').toISOString(), '2026-11-30T17:00:00.000Z');
});

test('service: ingest, throttle, alerts with cooldown, summary with cost', async (t) => {
  const k = await db();
  t.after(() => k.destroy());
  let clock = new Date('2026-12-17T01:00:00Z');
  const svc = createEnergyService({ db: k, now: () => clock, log: silent });
  await svc.saveSettings(1, { max_power_w: 1500, tariff: { type: 'flat', price: 2000, vatPct: 0 } }, 'customer_1');
  await assert.rejects(svc.saveSettings(1, { min_voltage: 250, max_voltage: 200 }), /min_voltage/);
  await assert.rejects(svc.saveSettings(1, { tariff: { type: 'x' } }), /type/);

  const base = clock.getTime();
  let r = await svc.ingest(1, { v: 230, w: 1000, kwh: 100 }, new Date(base));
  assert.equal(r.stored, true);
  assert.equal((await svc.ingest(1, { v: 230, w: 1000, kwh: 100.001 }, new Date(base + 2000))).stored, false); // throttled
  r = await svc.ingest(1, { v: 230, w: 1600, kwh: 100.5 }, new Date(base + 1800000));
  assert.ok(Math.abs(r.deltaKwh - 0.5) < 1e-9);
  assert.deepEqual(r.alerts.map((a) => a.kind), ['over_power']);
  r = await svc.ingest(1, { v: 230, w: 1600, kwh: 101 }, new Date(base + 3000000)); // 20 min later
  assert.equal(r.alerts.length, 0);                              // cooldown, not acknowledged
  const open = await svc.alerts(1);
  assert.equal(open.length, 1);
  assert.equal((await svc.acknowledge(1, open[0].energy_alert_id, 'customer_1')).acknowledged, true);
  assert.equal((await svc.alerts(1)).length, 0);

  clock = new Date(base + 7200000);
  const s = await svc.summary(1, { from: new Date(base - 1000), to: clock });
  assert.ok(Math.abs(s.total.kwh - 1) < 1e-6);
  assert.equal(s.total.cost, 2000);
  assert.equal(s.groups.length, 1);
  assert.equal(s.peak.power, 1600);
  assert.equal((await svc.latest(1)).meter_kwh, 101);
  await assert.rejects(svc.summary(1, { from: clock, to: new Date(base) }), /from/);

});

test('service: tiered summary counts kWh used earlier in the month', async (t) => {
  const k = await db();
  t.after(() => k.destroy());
  const svc = createEnergyService({ db: k, minIntervalS: 0, log: silent });
  await svc.saveSettings(2, { tariff: { type: 'tiered', vatPct: 0, tiers: [{ upTo: 10, price: 1000 }, { upTo: null, price: 3000 }] } });
  const at = (iso) => new Date(iso);
  await svc.ingest(2, { w: 100, kwh: 0 }, at('2026-12-02T00:00:00Z'));
  await svc.ingest(2, { w: 100, kwh: 8 }, at('2026-12-10T00:00:00Z'));
  await svc.ingest(2, { w: 100, kwh: 12 }, at('2026-12-15T00:00:00Z'));
  const s = await svc.summary(2, { from: at('2026-12-12T00:00:00Z'), to: at('2026-12-16T00:00:00Z') });
  assert.equal(s.total.kwh, 4);
  assert.equal(s.total.cost, 2 * 1000 + 2 * 3000);              // 8 kWh already used this month

});

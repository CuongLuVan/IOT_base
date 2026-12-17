'use strict';
/**
 * Chi phí điện. Biểu giá lưu theo thiết bị (energy_settings.tariff, JSON):
 *   {"type":"tiered","tiers":[{"upTo":50,"price":1984},...,{"upTo":null,"price":3460}],"vatPct":8,"currency":"VND"}
 *     bậc thang theo tổng kWh trong THÁNG (lũy kế từ ngày 1)
 *   {"type":"flat","price":2500,"vatPct":8}
 *   {"type":"tou","periods":[{"from":"22:00","to":"04:00","price":1200},...],"defaultPrice":2000,"vatPct":8}
 *     theo khung giờ (giờ địa phương), khung qua nửa đêm được
 *
 * DEFAULT_TARIFF là bậc thang sinh hoạt 6 bậc kiểu EVN với đơn giá MẪU: giá điện thay
 * đổi theo quyết định của nhà nước, người quản trị phải nhập biểu giá hiện hành.
 */
const DEFAULT_TARIFF = Object.freeze({
  type: 'tiered',
  currency: 'VND',
  vatPct: 8,
  sample: true,
  tiers: [
    { upTo: 50, price: 1984 },
    { upTo: 100, price: 2050 },
    { upTo: 200, price: 2380 },
    { upTo: 300, price: 2998 },
    { upTo: 400, price: 3350 },
    { upTo: null, price: 3460 },
  ],
});

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const minutes = (t) => { const m = HHMM.exec(t); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const isPrice = (p) => Number.isFinite(p) && p >= 0 && p <= 1e7;

function validateTariff(t) {
  if (!t || typeof t !== 'object') throw new Error('tariff phải là object');
  const vatPct = t.vatPct === undefined ? 0 : Number(t.vatPct);
  if (!(vatPct >= 0 && vatPct <= 100)) throw new Error('vatPct 0..100');
  const currency = typeof t.currency === 'string' && /^[A-Z]{3}$/.test(t.currency) ? t.currency : 'VND';
  if (t.type === 'flat') {
    if (!isPrice(t.price)) throw new Error('price không hợp lệ');
    return { type: 'flat', price: t.price, vatPct, currency };
  }
  if (t.type === 'tiered') {
    if (!Array.isArray(t.tiers) || !t.tiers.length || t.tiers.length > 10) throw new Error('tiers: 1..10 bậc');
    let last = 0;
    t.tiers.forEach((tier, i) => {
      if (!isPrice(tier.price)) throw new Error(`Bậc ${i + 1}: price không hợp lệ`);
      const isLast = i === t.tiers.length - 1;
      if (isLast ? tier.upTo !== null && tier.upTo !== undefined : !(Number.isFinite(tier.upTo) && tier.upTo > last)) {
        throw new Error(`Bậc ${i + 1}: upTo phải tăng dần, bậc cuối upTo = null`);
      }
      if (!isLast) last = tier.upTo;
    });
    return { type: 'tiered', tiers: t.tiers.map((x, i) => ({ upTo: i === t.tiers.length - 1 ? null : x.upTo, price: x.price })), vatPct, currency };
  }
  if (t.type === 'tou') {
    if (!isPrice(t.defaultPrice)) throw new Error('defaultPrice không hợp lệ');
    const periods = Array.isArray(t.periods) ? t.periods : [];
    if (periods.length > 10) throw new Error('Tối đa 10 khung giờ');
    periods.forEach((p, i) => {
      if (minutes(p.from) === null || minutes(p.to) === null || p.from === p.to || !isPrice(p.price)) throw new Error(`Khung ${i + 1} không hợp lệ`);
    });
    return { type: 'tou', periods: periods.map((p) => ({ from: p.from, to: p.to, price: p.price })), defaultPrice: t.defaultPrice, vatPct, currency };
  }
  throw new Error('type là tiered | flat | tou');
}

// Cost (before VAT) of addKwh when monthKwhBefore kWh were already used this month.
function tieredCost(tiers, monthKwhBefore, addKwh) {
  let cost = 0;
  let pos = monthKwhBefore;
  let left = addKwh;
  for (const tier of tiers) {
    if (left <= 0) break;
    const top = tier.upTo === null ? Infinity : tier.upTo;
    if (pos >= top) continue;
    const take = Math.min(left, top - pos);
    cost += take * tier.price;
    pos += take;
    left -= take;
  }
  return cost;
}

function touPrice(tariff, localMinute) {
  for (const p of tariff.periods) {
    const from = minutes(p.from);
    const to = minutes(p.to);
    const inside = from < to ? localMinute >= from && localMinute < to : localMinute >= from || localMinute < to;
    if (inside) return p.price;
  }
  return tariff.defaultPrice;
}

/**
 * Cost of a series of energy deltas, in time order:
 *   rows: [{deltaKwh, localMinute (0..1439), monthKey ('2026-12')}]
 * Tiered pricing restarts at each new monthKey. Returns {kwh, cost, costWithVat}.
 */
function costOf(tariff, rows, monthKwhBefore = {}) {
  const used = Object.assign({}, monthKwhBefore);
  let kwh = 0;
  let cost = 0;
  for (const r of rows) {
    const d = r.deltaKwh > 0 ? r.deltaKwh : 0;
    if (!d) continue;
    kwh += d;
    if (tariff.type === 'flat') cost += d * tariff.price;
    else if (tariff.type === 'tou') cost += d * touPrice(tariff, r.localMinute);
    else {
      const before = used[r.monthKey] || 0;
      cost += tieredCost(tariff.tiers, before, d);
      used[r.monthKey] = before + d;
    }
  }
  const round = (x) => Math.round(x * 100) / 100;
  return { kwh: Math.round(kwh * 1e6) / 1e6, cost: round(cost), costWithVat: round(cost * (1 + tariff.vatPct / 100)), currency: tariff.currency };
}

module.exports = { DEFAULT_TARIFF, validateTariff, tieredCost, touPrice, costOf };

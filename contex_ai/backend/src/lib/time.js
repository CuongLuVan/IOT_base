'use strict';
const nowIso = () => new Date().toISOString();
const nowMs = () => Date.now();
const addSec = (ms, sec) => ms + sec * 1000;
const toDbDate = (ms) => new Date(ms).toISOString();
const parseTs = (v) => {
  if (v === null || v === undefined || v === '') return NaN;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v; // seconds or ms
  if (/^\d+(\.\d+)?$/.test(String(v))) return parseTs(Number(v));
  return Date.parse(v);
};

// Local hour (0-23) and month (1-12) in an IANA timezone.
function localParts(ms, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timeZone || 'Asia/Ho_Chi_Minh', hour: '2-digit', month: '2-digit', hour12: false,
    }).formatToParts(new Date(ms));
    const get = (t) => Number(parts.find((p) => p.type === t).value);
    return { hour: get('hour') % 24, month: get('month') };
  } catch (_) {
    const d = new Date(ms);
    return { hour: d.getUTCHours(), month: d.getUTCMonth() + 1 };
  }
}
const daypart = (hour) => (hour < 11 ? 'morning' : hour < 14 ? 'noon' : 'afternoon');

module.exports = { nowIso, nowMs, addSec, toDbDate, parseTs, localParts, daypart };

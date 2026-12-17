/**
 * Scene và Automation nhiều thiết bị (bổ sung cho contextEngine.js: ngữ cảnh cũ
 * là 1 điều kiện -> 1 thiết bị, vẫn giữ nguyên). Chỉ có logic, không SQL/MQTT
 * (automationService trong contextService.js nối vào), test bằng đồng hồ giả.
 *
 * Định nghĩa:
 *   { id, owner, name, kind: 'automation' | 'scene', enabled, match: 'all' | 'any',
 *     conditions: [...], actions: [...], cooldownS, stopOnError }
 *
 * Điều kiện (automation; scene không có điều kiện, chỉ chạy một chạm):
 *   { type:'port',   device, mask, op:'all_on'|'any_on'|'all_off' }
 *   { type:'sensor', device, sensor:1..8, op:'>'|'>='|'<'|'<='|'=='|'!=', value, forS? }
 *       sensor N = giá trị thứ N của "va", cùng đơn vị firmware (nhiệt độ/độ ẩm x100)
 *       forS: điều kiện phải đúng liên tục forS giây (chống dao động quanh ngưỡng)
 *   { type:'time',   from:'HH:MM', to:'HH:MM', days?:[1..7] }   khung giờ (qua nửa đêm được)
 *   { type:'at',     time:'HH:MM', days?:[1..7] }               đúng phút đó (1 lần/ngày)
 *   days: 1 = thứ Hai ... 7 = Chủ nhật; bỏ trống = mọi ngày. Giờ theo timeZone.
 *   match 'all' = AND, 'any' = OR.
 *
 * Hành động (chạy tuần tự):
 *   { type:'device', device, value:0..255, mask?:1..255 }  -> {"com":1,"value","mask"}
 *   { type:'delay',  seconds:1..3600 }
 *
 * Kích hoạt: cạnh lên (sai -> đúng) của tổ hợp điều kiện. Lúc nạp khởi động chưa
 * biết trạng thái trước nên lần đánh giá đầu chỉ ghi nhận. Chống lặp:
 *   - cooldownS giữa hai lần chạy (cạnh lên trong cooldown chờ tối đa pendingMaxMs);
 *   - đang chạy thì lần kích hoạt mới bị bỏ qua và ghi lịch sử 'skipped';
 *   - thiết bị vừa điều khiển tay (manualHoldMs) -> bước đó bị bỏ qua (chỉ automation;
 *     scene do người dùng bấm nên vẫn chạy).
 * Mỗi bước thiết bị: đã đúng trạng thái thì không gửi; gửi rồi chờ thiết bị báo đúng
 * trạng thái trong timeoutS, không thì gửi lại tối đa retry lần. Hai lần chạy cùng
 * nhắm một thiết bị: bước sau chờ bước trước xong (tối đa timeoutS).
 * Kết thúc mỗi lần chạy gọi onRunFinished(record) để lưu lịch sử.
 */
const DEFAULTS = {
  manualHoldMs: 5 * 60 * 1000,
  offlineMs: 90 * 1000,
  pendingMaxMs: 5 * 60 * 1000,
  timeoutS: 10,
  retry: 2,
};
const LIMITS = { conditions: 10, actions: 20, delayS: 3600, cooldownS: 86400, forS: 86400, sensors: 8 };
const SENSOR_OPS = {
  '>': (a, b) => a > b, '>=': (a, b) => a >= b, '<': (a, b) => a < b,
  '<=': (a, b) => a <= b, '==': (a, b) => a === b, '!=': (a, b) => a !== b,
};
const PORT_OPS = {
  all_on: (port, mask) => (port & mask) === mask,
  any_on: (port, mask) => (port & mask) !== 0,
  all_off: (port, mask) => (port & mask) === 0,
};
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

function toMinutes(text) {
  const m = HHMM.exec(text);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

// Local weekday (1 = Monday) and minute of day in timeZone.
function localClock(ms, timeZone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(ms));
  const get = (t) => parts.find((p) => p.type === t).value;
  const day = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(get('weekday')) + 1;
  return { day, minute: (Number(get('hour')) % 24) * 60 + Number(get('minute')) };
}

class ValidationError extends Error {}
const fail = (message) => { throw new ValidationError(message); };
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

function validateDays(days, where) {
  if (days === undefined || days === null) return undefined;
  if (!Array.isArray(days) || !days.length || !days.every((d) => isInt(d, 1, 7))) fail(where + ': days là mảng 1..7');
  return [...new Set(days)].sort();
}

// Throws ValidationError; returns the normalised definition. deviceIds: Set of usable device ids.
function validateDefinition(input, deviceIds) {
  const def = input || {};
  const kind = def.kind === 'scene' ? 'scene' : 'automation';
  const match = def.match === 'any' ? 'any' : 'all';
  const device = (id, where) => {
    const n = Number(id);
    if (!deviceIds.has(n)) fail(where + ': thiết bị ' + id + ' không thuộc quyền điều khiển của tài khoản');
    return n;
  };
  const conditions = Array.isArray(def.conditions) ? def.conditions : [];
  const actions = Array.isArray(def.actions) ? def.actions : [];
  if (kind === 'automation' && !conditions.length) fail('Automation cần ít nhất một điều kiện');
  if (kind === 'scene' && conditions.length) fail('Scene không có điều kiện (chạy một chạm)');
  if (conditions.length > LIMITS.conditions) fail('Tối đa ' + LIMITS.conditions + ' điều kiện');
  if (!actions.some((a) => a && a.type === 'device')) fail('Cần ít nhất một hành động điều khiển thiết bị');
  if (actions.length > LIMITS.actions) fail('Tối đa ' + LIMITS.actions + ' hành động');

  const outConditions = conditions.map((c, i) => {
    const where = 'Điều kiện ' + (i + 1);
    switch (c && c.type) {
      case 'port':
        if (!PORT_OPS[c.op]) fail(where + ': op là all_on | any_on | all_off');
        if (!isInt(c.mask, 1, 255)) fail(where + ': mask 1..255');
        return { type: 'port', device: device(c.device, where), mask: c.mask, op: c.op };
      case 'sensor': {
        if (!SENSOR_OPS[c.op]) fail(where + ': op không hợp lệ');
        if (!isInt(c.sensor, 1, LIMITS.sensors)) fail(where + ': sensor 1..' + LIMITS.sensors);
        if (!Number.isFinite(c.value)) fail(where + ': value phải là số');
        const forS = c.forS === undefined || c.forS === null ? 0 : c.forS;
        if (!isInt(forS, 0, LIMITS.forS)) fail(where + ': forS 0..' + LIMITS.forS);
        return { type: 'sensor', device: device(c.device, where), sensor: c.sensor, op: c.op, value: c.value, forS };
      }
      case 'time':
        if (toMinutes(c.from) === null || toMinutes(c.to) === null || c.from === c.to) fail(where + ': from/to dạng HH:MM, khác nhau');
        return { type: 'time', from: c.from, to: c.to, days: validateDays(c.days, where) };
      case 'at':
        if (toMinutes(c.time) === null) fail(where + ': time dạng HH:MM');
        return { type: 'at', time: c.time, days: validateDays(c.days, where) };
      default:
        return fail(where + ': type là port | sensor | time | at');
    }
  });
  const outActions = actions.map((a, i) => {
    const where = 'Hành động ' + (i + 1);
    if (a && a.type === 'delay') {
      if (!isInt(a.seconds, 1, LIMITS.delayS)) fail(where + ': seconds 1..' + LIMITS.delayS);
      return { type: 'delay', seconds: a.seconds };
    }
    if (a && a.type === 'device') {
      if (!isInt(a.value, 0, 255)) fail(where + ': value 0..255');
      if (a.mask !== undefined && a.mask !== null && !isInt(a.mask, 1, 255)) fail(where + ': mask 1..255');
      const out = { type: 'device', device: device(a.device, where), value: a.value };
      if (a.mask) out.mask = a.mask;
      return out;
    }
    return fail(where + ': type là device | delay');
  });
  const cooldownS = def.cooldownS === undefined || def.cooldownS === null ? 60 : def.cooldownS;
  if (!isInt(cooldownS, 0, LIMITS.cooldownS)) fail('cooldownS 0..' + LIMITS.cooldownS);
  const name = String(def.name == null ? '' : def.name).trim().slice(0, 100);
  if (!name) fail('Cần tên');
  return {
    name, kind, match, enabled: def.enabled !== false, cooldownS, stopOnError: def.stopOnError === true,
    conditions: outConditions, actions: outActions,
  };
}

// Devices an automation reads or drives.
function devicesOf(def) {
  const ids = new Set();
  (def.conditions || []).forEach((c) => { if (c.device !== undefined) ids.add(c.device); });
  (def.actions || []).forEach((a) => { if (a.device !== undefined) ids.add(a.device); });
  return ids;
}

class AutomationEngine {
  /**
   * send(deviceId, command) -> Promise; onRunFinished(record); log(level, message).
   */
  constructor({ send, onRunFinished = () => {}, now = Date.now, log = () => {}, timeZone = 'Asia/Ho_Chi_Minh', options = {} }) {
    this.send = send;
    this.onRunFinished = onRunFinished;
    this.now = now;
    this.log = log;
    this.timeZone = timeZone;
    this.options = Object.assign({}, DEFAULTS, options);
    this.automations = new Map(); // id -> definition (+ id, owner)
    this.runtime = new Map();     // id -> { result, condSince[], pendingSince, lastFiredAt, lastRun }
    this.runs = new Map();        // id -> active execution
    this.devices = new Map();     // deviceId -> { port, button, sensors, at }
    this.manualUntil = new Map();
    this.runSeq = 0;
  }

  setAutomations(list) {
    this.automations.clear();
    this.runtime.clear();
    list.forEach((a) => this._add(a, null));
    this._evaluateAll();
  }

  // Created or edited: fires at the next evaluation if its conditions hold now.
  upsert(a) {
    const prev = this.runtime.get(a.id);
    this._add(a, false);
    if (prev) this.runtime.get(a.id).lastFiredAt = prev.lastFiredAt;
    this._evaluate(this.automations.get(a.id));
    this._processPending();
  }

  remove(id) {
    this.automations.delete(id);
    this.runtime.delete(id);
    const run = this.runs.get(id);
    if (run) this._finish(run, 'cancelled', 'automation đã bị xóa');
  }

  _add(a, result) {
    this.automations.set(a.id, a);
    this.runtime.set(a.id, { result, condSince: [], pendingSince: null, lastFiredAt: null, lastRun: null });
  }

  noteManual(deviceId) {
    this.manualUntil.set(deviceId, this.now() + this.options.manualHoldMs);
  }

  handleStatus(deviceId, status) {
    const previous = this.devices.get(deviceId);
    if (previous && Number.isInteger(status.button) && Number.isInteger(previous.button) && status.button !== previous.button) {
      this.noteManual(deviceId);
    }
    this.devices.set(deviceId, Object.assign({}, previous, status, { at: this.now() }));
    this.automations.forEach((a) => {
      if (a.kind === 'automation' && devicesOf(a).has(deviceId)) this._evaluate(a);
    });
    this._processPending();
    this._advanceAll();
  }

  // The device refused a command (wrong password): the waiting step fails without retry.
  handleRejected(deviceId, reason) {
    this.runs.forEach((run) => {
      const w = run.wait;
      if (w && w.kind === 'confirm' && w.device === deviceId) this._stepDone(run, 'failed', reason);
    });
    this._advanceAll();
  }

  // One-touch run (scene, or "run now" of an automation). Throws when already running.
  run(id, { by = null } = {}) {
    const a = this.automations.get(id);
    if (!a) throw new ValidationError('Không tìm thấy');
    if (this.runs.has(id)) throw new ValidationError('Đang chạy, chờ lần trước kết thúc');
    const record = this._start(a, 'manual', by);
    this._advanceAll();
    return record.runId;
  }

  tick() {
    this._evaluateAll();
    this._processPending();
    this._advanceAll();
  }

  status(id) {
    const r = this.runtime.get(id);
    if (!r) return null;
    const run = this.runs.get(id);
    return {
      result: r.result, pending: r.pendingSince != null, running: Boolean(run),
      step: run ? run.index + 1 : 0, lastFiredAt: r.lastFiredAt, lastRun: r.lastRun,
    };
  }

  // ---- conditions ----
  _evaluateAll() {
    this.automations.forEach((a) => { if (a.kind === 'automation') this._evaluate(a); });
  }

  _condition(a, c, i, run) {
    const now = this.now();
    if (c.type === 'time' || c.type === 'at') {
      const clock = localClock(now, this.timeZone);
      if (c.days && !c.days.includes(clock.day)) return false;
      if (c.type === 'at') return clock.minute === toMinutes(c.time);
      const from = toMinutes(c.from);
      const to = toMinutes(c.to);
      return from < to ? clock.minute >= from && clock.minute < to : clock.minute >= from || clock.minute < to;
    }
    const s = this.devices.get(c.device);
    if (!s || now - s.at > this.options.offlineMs) return null;
    if (c.type === 'port') return Number.isInteger(s.port) ? PORT_OPS[c.op](s.port, c.mask) : null;
    const value = s.sensors ? s.sensors[c.sensor - 1] : undefined;
    if (!Number.isFinite(value)) return null;
    const raw = SENSOR_OPS[c.op](value, c.value);
    if (!c.forS) return raw;
    if (!raw) { run.condSince[i] = null; return false; }
    if (run.condSince[i] == null) run.condSince[i] = now;
    return now - run.condSince[i] >= c.forS * 1000;
  }

  _evaluate(a) {
    const run = this.runtime.get(a.id);
    if (!run) return;
    if (!a.enabled) { run.result = null; run.pendingSince = null; return; }
    const values = a.conditions.map((c, i) => this._condition(a, c, i, run));
    let result;
    if (a.match === 'any') result = values.includes(true) ? true : (values.every((v) => v === false) ? false : null);
    else result = values.includes(false) ? false : (values.every((v) => v === true) ? true : null);
    if (result === null) return; // a device has not reported: keep the last result
    if (result && run.result === false) run.pendingSince = this.now();
    if (!result) run.pendingSince = null;
    run.result = result;
  }

  _processPending() {
    const now = this.now();
    this.runtime.forEach((r, id) => {
      const a = this.automations.get(id);
      if (!a || r.pendingSince == null) return;
      if (this.runs.has(id)) {
        r.pendingSince = null;
        this._record(a, 'condition', null, 'skipped', 'đang chạy lần trước');
        return;
      }
      if (r.lastFiredAt != null && now - r.lastFiredAt < a.cooldownS * 1000) {
        if (now - r.pendingSince > this.options.pendingMaxMs) {
          r.pendingSince = null;
          this._record(a, 'condition', null, 'skipped', 'trong thời gian cooldown');
        }
        return;
      }
      r.pendingSince = null;
      this._start(a, 'condition', null);
    });
  }

  // ---- execution ----
  _start(a, trigger, by) {
    const r = this.runtime.get(a.id);
    const now = this.now();
    if (r) r.lastFiredAt = now;
    const record = {
      runId: ++this.runSeq, automationId: a.id, owner: a.owner, name: a.name, kind: a.kind, trigger, by,
      startedAt: now, finishedAt: null, outcome: null, note: null,
      steps: a.actions.map((s, i) => ({ index: i + 1, type: s.type, device: s.device, outcome: null, attempts: 0, note: null })),
    };
    this.runs.set(a.id, { automation: a, record, index: 0, wait: null, failed: 0 });
    this.log('info', 'Automation #' + a.id + ' bắt đầu (' + trigger + ')');
    return record;
  }

  _advanceAll() {
    // Each step may finish synchronously; loop until no run moves.
    for (let guard = 0; guard < 100; guard++) {
      let moved = false;
      for (const run of [...this.runs.values()]) if (this._advance(run)) moved = true;
      if (!moved) break;
    }
  }

  _deviceBusy(deviceId, self) {
    for (const run of this.runs.values()) {
      if (run !== self && run.wait && run.wait.kind === 'confirm' && run.wait.device === deviceId) return true;
    }
    return false;
  }

  _inState(status, step) {
    const mask = step.mask || 0xFF;
    return Number.isInteger(status.port) && (status.port & mask) === (step.value & mask);
  }

  // Returns true when the run changed state.
  _advance(run) {
    const a = run.automation;
    const now = this.now();
    if (run.index >= a.actions.length) {
      this._finish(run, run.failed === 0 ? 'ok' : (run.failed === run.record.steps.filter((s) => s.type === 'device').length ? 'failed' : 'partial'));
      return true;
    }
    const step = a.actions[run.index];
    const w = run.wait;
    if (step.type === 'delay') {
      if (!w) { run.wait = { kind: 'delay', until: now + step.seconds * 1000 }; return true; }
      if (now >= w.until) { this._stepDone(run, 'ok'); return true; }
      return false;
    }
    const target = this.devices.get(step.device);
    const timeoutMs = this.options.timeoutS * 1000;
    if (!w) {
      if (run.record.trigger === 'condition' && (this.manualUntil.get(step.device) || 0) > now) {
        this._stepDone(run, 'skipped', 'thiết bị vừa được điều khiển thủ công');
        return true;
      }
      run.wait = { kind: 'ready', device: step.device, since: now };
      return true;
    }
    if (w.kind === 'ready') {
      const online = target && now - target.at <= this.options.offlineMs;
      if (!online || this._deviceBusy(step.device, run)) {
        if (now - w.since >= timeoutMs) {
          this._stepDone(run, 'failed', online ? 'thiết bị đang bận với lệnh khác' : 'thiết bị offline');
          return true;
        }
        return false;
      }
      if (this._inState(target, step)) { this._stepDone(run, 'ok', 'đã đúng trạng thái, không gửi'); return true; }
      run.wait = { kind: 'confirm', device: step.device, sentAt: now, attempt: 1 };
      this._send(run, step);
      return true;
    }
    // confirm
    if (target && target.at >= w.sentAt && this._inState(target, step)) { this._stepDone(run, 'ok'); return true; }
    if (now - w.sentAt < timeoutMs) return false;
    if (w.attempt > this.options.retry) {
      this._stepDone(run, 'failed', 'không xác nhận sau ' + w.attempt + ' lần gửi');
      return true;
    }
    w.attempt++;
    w.sentAt = now;
    this._send(run, step);
    return true;
  }

  _send(run, step) {
    const command = { com: 1, value: step.value };
    if (step.mask) command.mask = step.mask;
    run.record.steps[run.index].attempts = run.wait.attempt;
    // Not published (broker down, ACL): the confirmation timeout resends it.
    const warn = (error) => this.log('warn', 'Automation #' + run.automation.id + ' gửi lỗi: ' + error.message);
    try {
      Promise.resolve(this.send(step.device, command)).catch(warn);
    } catch (error) {
      warn(error);
    }
  }

  _stepDone(run, outcome, note = null) {
    const s = run.record.steps[run.index];
    s.outcome = outcome;
    s.note = note;
    if (outcome === 'failed') run.failed++;
    run.wait = null;
    run.index++;
    if (outcome === 'failed' && run.automation.stopOnError) {
      for (let i = run.index; i < run.record.steps.length; i++) run.record.steps[i].outcome = 'not_run';
      run.index = run.automation.actions.length;
    }
  }

  _finish(run, outcome, note = null) {
    const record = run.record;
    record.finishedAt = this.now();
    record.outcome = outcome;
    record.note = note;
    this.runs.delete(record.automationId);
    const r = this.runtime.get(record.automationId);
    if (r) r.lastRun = { runId: record.runId, outcome, at: record.finishedAt };
    this.log('info', 'Automation #' + record.automationId + ' kết thúc: ' + outcome);
    this.onRunFinished(record);
  }

  _record(a, trigger, by, outcome, note) {
    const now = this.now();
    this.onRunFinished({
      runId: ++this.runSeq, automationId: a.id, owner: a.owner, name: a.name, kind: a.kind, trigger, by,
      startedAt: now, finishedAt: now, outcome, note, steps: [],
    });
  }
}

module.exports = { AutomationEngine, validateDefinition, devicesOf, ValidationError, localClock, LIMITS };

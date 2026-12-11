'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const S = { token: localStorage.getItem('token'), user: null, zones: [], zone: null, socket: null, dash: null };
  const FEEL = { very_cold: 'Rất lạnh', cold: 'Hơi lạnh', comfortable: 'Thoải mái', hot: 'Hơi nóng', very_hot: 'Rất nóng' };

  async function api(method, path, body) {
    const res = await fetch('/api' + path, {
      method, headers: { 'Content-Type': 'application/json', ...(S.token ? { Authorization: `Bearer ${S.token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (res.status === 401 && S.token) { logoutLocal(); }
    if (!res.ok) throw Object.assign(new Error(json.message || json.error || res.statusText), { status: res.status, code: json.error });
    return json;
  }
  const toast = (msg) => { const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 8000); };
  const text = (el, v) => { el.textContent = v === null || v === undefined ? '--' : v; };
  const fmt = (v, d = 1) => (v === null || v === undefined ? '--' : Number(v).toFixed(d));
  const isStaff = () => ['admin', 'ac_operator'].includes(S.user.role);

  function logoutLocal() { localStorage.removeItem('token'); S.token = null; location.reload(); }

  async function boot() {
    if (!S.token) return;
    try { S.user = (await api('GET', '/auth/me')).user; } catch (_) { return; }
    $('loginBox').hidden = true; $('app').hidden = false; $('top').hidden = false;
    text($('who'), `${S.user.display_name} (${S.user.role})`);
    S.zones = await api('GET', '/zones');
    const sel = $('zoneSel'); sel.textContent = '';
    for (const z of S.zones) { const o = document.createElement('option'); o.value = z.id; o.textContent = z.name; sel.appendChild(o); }
    S.zone = (S.user.zone_id && S.zones.find((z) => z.id === S.user.zone_id)) ? S.user.zone_id : (S.zones[0] && S.zones[0].id);
    sel.value = S.zone; sel.onchange = () => { S.zone = sel.value; refresh(); };
    $('staffCard').hidden = !isStaff(); $('adminCard').hidden = S.user.role !== 'admin';
    connectSocket(); registerSw(); await refresh();
    const q = new URLSearchParams(location.search);
    if (q.get('proposal')) { history.replaceState(null, '', '/'); await refresh(); toast('Mở đề xuất từ thông báo. Hãy xem lý do rồi chọn xác nhận hoặc từ chối.'); }
  }

  function connectSocket() {
    S.socket = io({ auth: { token: S.token } });
    S.socket.on('zone_update', (e) => { if (e.zone_id === S.zone) refresh(); });
    S.socket.on('proposal_update', (e) => { if (e.zone_id === S.zone) refresh(); });
    S.socket.on('notification', (n) => { toast(`${n.title}\n${n.body}`); refresh(); });
  }

  async function refresh() {
    if (!S.zone) return;
    const d = await api('GET', `/zones/${S.zone}/dashboard`);
    S.dash = d;
    text($('zName'), d.zone.name);
    text($('tVal'), fmt(d.climate.temperature)); text($('hVal'), fmt(d.climate.humidity, 0));
    const q = { good: 'Dữ liệu cảm biến tốt', stale: 'Cảm biến mất kết nối, dữ liệu đã cũ', degraded: 'Các cảm biến lệch nhau, độ tin cậy thấp', none: 'Chưa có cảm biến' }[d.climate.quality] || d.climate.quality;
    text($('qLine'), `${q}${d.climate.trend_per_hour ? ` · xu hướng ${d.climate.trend_per_hour > 0 ? '+' : ''}${d.climate.trend_per_hour}°C/giờ` : ''}`);
    text($('acSet'), d.ac ? d.ac.setpoint : null); text($('acState'), d.ac ? `(${d.ac.status})` : '');
    const pct = (x) => Math.round(x * 100);
    for (const [k, v] of [['Hot', d.feedback.hot_ratio], ['Ok', d.feedback.comfortable_ratio], ['Cold', d.feedback.cold_ratio]]) {
      $(`b${k}`).style.width = `${pct(v) * 0.6}%`; text($(`p${k}`), `${pct(v)}%`);
    }
    const cons = { insufficient: 'Chưa đủ phản ánh để kết luận', split: 'Ý kiến đang chia đều', hot: 'Đa số thấy nóng', cold: 'Đa số thấy lạnh', comfortable: 'Đa số thấy thoải mái' }[d.feedback.consensus];
    text($('voteInfo'), `${d.feedback.participant_count} người phản ánh (${pct(d.feedback.participation_ratio)}% khu vực) · ${cons}`);
    const mine = d.my_feedback;
    text($('myFb'), mine ? `Phản ánh hiện tại của bạn: ${FEEL[mine.intensity === 2 ? `very_${mine.feeling}` : mine.feeling] || mine.feeling}` : '');
    $('btnWithdraw').hidden = !mine; $('btnWithdraw').onclick = async () => { await api('DELETE', `/feedback/${mine.id}`); refresh(); };
    const zone = S.zones.find((z) => z.id === S.zone);
    $('presenceBox').hidden = !(zone && zone.is_meeting_room);
    renderProposal(d.proposal);
    if (isStaff()) await renderStaff(d);
    if (S.user.role === 'admin') await renderAdmin();
  }

  function renderProposal(p) {
    $('proposalCard').hidden = !p;
    if (!p) return;
    const dir = p.recommended_setpoint < p.current_setpoint ? 'xuống' : 'lên';
    text($('propText'), `AI đề xuất chỉnh điều hòa ${dir} ${p.recommended_setpoint}°C (hiện ${p.current_setpoint}°C). ${p.reason || ''}`);
    text($('propMeta'), `Trạng thái: ${p.status} · độ tin cậy ${Math.round((p.confidence || 0) * 100)}%`);
    const can = isStaff() && ['NOTIFIED', 'SNOOZED'].includes(p.status);
    $('propActions').hidden = !can;
    if (!can) return;
    text($('pAccept'), `Đồng ý, điều chỉnh ${dir} ${p.recommended_setpoint}°C`);
    const act = (path, body) => async () => { try { await api('POST', `/proposals/${p.id}/${path}`, body); } catch (e) { toast(e.message); } refresh(); };
    $('pAccept').onclick = act('accept'); $('pSnooze').onclick = act('snooze');
    $('pReject').onclick = () => { const reason = prompt('Lý do từ chối (không bắt buộc):') || ''; act('reject', { reason })(); };
  }

  async function renderStaff(d) {
    const box = $('sensorList'); box.textContent = '';
    for (const s of d.sensors || []) {
      const div = document.createElement('div'); div.className = 'item small';
      div.textContent = `${s.device_id} (${s.location_label || '-'}) · ${s.status} · pin ${s.battery ?? '--'}% · ${s.last_seen_at || 'chưa có dữ liệu'}`;
      box.appendChild(div);
    }
    $('lockChk').checked = Boolean(d.settings && d.settings.control_locked);
    $('lockChk').onchange = async (e) => { await api('POST', `/zones/${S.zone}/control-lock`, { locked: e.target.checked }); refresh(); };
    $('btnAnalyze').onclick = async () => { const r = await api('POST', `/climate/analyze/${S.zone}`); toast(r.blocked.length ? `Chưa đề xuất: ${r.blocked.join(', ')}` : 'Đã tạo đề xuất'); refresh(); };
    $('btnManual').onclick = async () => {
      if (!d.ac) return toast('Khu vực chưa có điều hòa');
      try { await api('POST', `/ac/${d.ac.id}/manual-control`, { temperature: Number($('manualT').value) }); toast('Đã gửi lệnh thủ công'); } catch (e) { toast(e.message); }
      refresh();
    };
    const list = await api('GET', `/proposals?zone_id=${S.zone}`);
    const pl = $('propList'); pl.textContent = '';
    for (const p of list.slice(0, 15)) {
      const div = document.createElement('div'); div.className = 'item small';
      const pill = document.createElement('span'); pill.className = `pill ${p.status}`; pill.textContent = p.status;
      div.append(pill, ` ${p.current_setpoint}→${p.recommended_setpoint}°C · ${p.created_at} ${p.status_note ? '· ' + p.status_note : ''}`);
      pl.appendChild(div);
    }
  }

  async function renderAdmin() {
    const o = await api('GET', '/admin/overview');
    text($('overview'), JSON.stringify(o, null, 2));
    const logs = await api('GET', '/admin/audit-logs?limit=15');
    const box = $('auditList'); box.textContent = '';
    for (const l of logs) { const d = document.createElement('div'); d.className = 'item'; d.textContent = `${l.created_at} · ${l.action} ${l.object_type || ''} ${l.object_id || ''}`; box.appendChild(d); }
  }

  // ----- feedback -----
  $('feelBtns').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-f]'); if (!b) return;
    $('fbErr').textContent = '';
    try {
      await api('POST', '/feedback', { feeling: b.dataset.f, comment: $('comment').value, zone_id: S.zone });
      $('comment').value = ''; toast('Cảm ơn bạn đã phản ánh!'); refresh();
    } catch (err) { text($('fbErr'), err.message); }
  });
  $('btnCheckin').onclick = async () => { try { await api('POST', '/presence/check-in', { zone_id: S.zone }); toast('Đã check-in phòng họp'); } catch (e) { toast(e.message); } };

  // ----- auth -----
  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault(); const f = new FormData(e.target);
    try {
      const r = await api('POST', '/auth/login', { username: f.get('username'), password: f.get('password') });
      localStorage.setItem('token', r.token); S.token = r.token; location.reload();
    } catch (err) { text($('loginErr'), err.message); }
  });
  $('btnLogout').onclick = async () => { try { await api('POST', '/auth/logout'); } catch (_) { /* ignore */ } logoutLocal(); };

  // ----- web push: explain first, ask permission only after explicit consent -----
  async function registerSw() { if ('serviceWorker' in navigator) { try { await navigator.serviceWorker.register('/sw.js'); } catch (_) { /* needs https */ } } }
  const b64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  $('btnNotify').onclick = () => { $('consent').hidden = false; };
  $('consentNo').onclick = () => { $('consent').hidden = true; };
  $('consentYes').onclick = async () => {
    $('consent').hidden = true;
    try {
      if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) return toast('Trình duyệt không hỗ trợ thông báo đẩy.');
      const { publicKey } = await api('GET', '/push/public-key');
      if (!publicKey) return toast('Máy chủ chưa cấu hình Web Push; bạn vẫn nhận thông báo khi đang mở trang.');
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') return toast('Bạn chưa cấp quyền thông báo.');
      const reg = await navigator.serviceWorker.ready;
      const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(publicKey) });
      await api('POST', '/push/subscribe', { subscription: sub.toJSON() });
      toast('Đã bật thông báo.');
    } catch (e) { toast(`Không bật được thông báo: ${e.message}`); }
  };

  boot();
})();

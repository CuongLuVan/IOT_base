import React from 'react';
import {
  Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, Grid, MenuItem, Paper, Table, TableBody,
  TableCell, TableContainer, TableHead, TableRow, TextField, Tooltip, Typography,
} from '@material-ui/core';
import Swal from 'sweetalert2';
import {
  acknowledgeMqttIdentityAlert, approveMqttIdentityRecovery, compromiseMqttIdentity, getMqttIdentity,
  getMqttIdentityOverview, quarantineMqttIdentity, releaseMqttIdentity,
} from '../../../api/httpBaseUtil';

// Cloned MQTT identities. Data: web_manager /api/mqtt-clients/identity/* ->
// Broker Registry (mqttBroker/registry/identityGuard.js). The broker never kicks
// out a connected session because a newcomer uses the same clientId: it refuses
// the newcomer, records it and alerts here. Copied keys pass every crypto check,
// so the alerts are behavioural evidence for the administrator to judge:
// quarantine while investigating, mark compromised (revokes certificate + HMAC
// key), then verify the real device and issue it a new identity.
const REFRESH_MS = 30000;

const STATUS = {
  active: { label: 'Bình thường', color: '#2e7d32' },
  quarantined: { label: 'Đang cách ly', color: '#ed6c02' },
  compromised: { label: 'Bị lộ - đã thu hồi', color: '#c62828' },
  recovering: { label: 'Chờ cấp lại', color: '#6a1b9a' },
};
const REASONS = {
  concurrent_sessions: 'Hai thiết bị cùng danh tính đang online',
  session_flapping: 'Phiên luân phiên giữa nhiều địa chỉ',
  counter_regression: 'Bộ đếm challenge bị lùi',
};
const EVENTS = {
  connected: 'Kết nối',
  disconnected: 'Ngắt kết nối',
  stale_takeover: 'Thay phiên cũ đã treo',
  duplicate_rejected: 'Từ chối kết nối trùng',
  blocked: 'Chặn (cách ly/thu hồi)',
  suspected_clone: 'NGHI SAO CHÉP',
  challenge_ok: 'Challenge hợp lệ',
  challenge_failed: 'Challenge sai',
  challenge_timeout: 'Challenge quá hạn',
  challenge_replay: 'Phát lại challenge',
  counter_regression: 'Bộ đếm bị lùi',
  counter_jump: 'Bộ đếm nhảy bất thường',
  quarantined: 'Cách ly',
  released: 'Bỏ cách ly',
  compromised: 'Xác nhận bị lộ',
  recovery_approved: 'Duyệt khôi phục',
  identity_reissued: 'Đã cấp danh tính mới',
  alert_acknowledged: 'Đã xem cảnh báo',
};
const SEVERITY_COLOR = { critical: '#c62828', warning: '#ed6c02', info: 'inherit' };
const METHODS = [
  { value: 'physical_inspection', label: 'Kiểm tra trực tiếp thiết bị' },
  { value: 'serial_match', label: 'Đối chiếu số serial / MAC' },
  { value: 'owner_confirmation', label: 'Chủ sở hữu xác nhận' },
  { value: 'factory_reflash', label: 'Nạp lại firmware tại xưởng' },
  { value: 'other', label: 'Khác (ghi chú)' },
];
const FILTERS = [
  { value: 'attention', label: 'Cần chú ý' },
  { value: 'all', label: 'Tất cả' },
  { value: 'online', label: 'Đang online' },
  { value: 'blocked', label: 'Cách ly / thu hồi' },
];

const fmt = (iso) => (iso ? new Date(iso).toLocaleString('vi-VN') : '—');
const errorText = (e) => (e && e.response && e.response.data && e.response.data.error) || (e && e.message) || String(e);
const escapeHtml = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function needsAttention(c) {
  return c.openAlerts > 0 || c.status !== 'active' || c.last24h.duplicates > 0 || c.last24h.challengeFailures > 0;
}

function matches(c, filter, search) {
  if (search && !c.clientId.toLowerCase().includes(search.toLowerCase())) return false;
  switch (filter) {
    case 'attention': return needsAttention(c);
    case 'online': return c.online;
    case 'blocked': return c.status !== 'active';
    default: return true;
  }
}

function StatusChip({ status }) {
  const s = STATUS[status] || { label: status, color: '#616161' };
  return <Chip size="small" label={s.label} style={{ backgroundColor: s.color, color: '#fff' }} />;
}

function HistoryTable({ history }) {
  return (
    <TableContainer style={{ maxHeight: 360 }}>
      <Table size="small" stickyHeader>
        <TableHead>
          <TableRow>
            <TableCell>Thời gian</TableCell>
            <TableCell>Sự kiện</TableCell>
            <TableCell>Địa chỉ</TableCell>
            <TableCell>Cert (rút gọn)</TableCell>
            <TableCell>Chi tiết</TableCell>
          </TableRow>
        </TableHead>
        <TableBody>
          {history.map((e) => (
            <TableRow key={e.id}>
              <TableCell style={{ whiteSpace: 'nowrap' }}>{fmt(e.at)}</TableCell>
              <TableCell style={{ color: SEVERITY_COLOR[e.severity], fontWeight: e.severity === 'info' ? 400 : 600 }}>{EVENTS[e.type] || e.type}</TableCell>
              <TableCell>{e.remote || '—'}{e.existingRemote ? <Typography variant="caption" display="block">phiên đang chạy: {e.existingRemote}</Typography> : null}</TableCell>
              <TableCell><Typography variant="caption">{e.fingerprint || '—'}</Typography></TableCell>
              <TableCell><Typography variant="caption">{[e.detail, e.by ? 'bởi ' + e.by : null].filter(Boolean).join(' · ') || '—'}</Typography></TableCell>
            </TableRow>
          ))}
          {!history.length && <TableRow><TableCell colSpan={5} align="center">Chưa có lịch sử.</TableCell></TableRow>}
        </TableBody>
      </Table>
    </TableContainer>
  );
}

function RecoveryDialog({ clientId, onClose, onDone }) {
  const [form, setForm] = React.useState({ method: 'physical_inspection', reference: '', note: '', ttl_hours: 72 });
  const set = (name) => (e) => setForm((f) => ({ ...f, [name]: e.target.value }));
  const submit = async () => {
    if (form.method !== 'other' && !form.reference.trim()) {
      Swal.fire('Thiếu thông tin', 'Nhập số serial / MAC / mã phiếu đã dùng để xác minh thiết bị.', 'warning');
      return;
    }
    try {
      await approveMqttIdentityRecovery(clientId, { method: form.method, reference: form.reference.trim() || null, note: form.note.trim() || null, ttl_hours: Number(form.ttl_hours) });
      onDone();
    } catch (e) {
      // httpPostData already reports the failure.
    }
  };
  return (
    <Dialog open onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>Duyệt khôi phục {clientId}</DialogTitle>
      <DialogContent>
        <Typography variant="body2" gutterBottom>
          Chỉ duyệt khi đã xác minh <b>thiết bị thật</b> ngoài hệ thống (cầm thiết bị, đối chiếu serial/MAC, chủ sở hữu xác nhận).
          Sau khi duyệt, chỉ <b>một</b> danh tính mới (key, chứng chỉ, HMAC key mới) được cấp trong thời hạn; chứng chỉ cũ vẫn bị thu hồi.
        </Typography>
        <TextField select fullWidth margin="dense" label="Cách xác minh" value={form.method} onChange={set('method')} variant="outlined">
          {METHODS.map((m) => <MenuItem key={m.value} value={m.value}>{m.label}</MenuItem>)}
        </TextField>
        <TextField fullWidth margin="dense" label="Serial / MAC / mã phiếu" value={form.reference} onChange={set('reference')} inputProps={{ maxLength: 120 }} variant="outlined" />
        <TextField fullWidth margin="dense" label="Ghi chú" value={form.note} onChange={set('note')} inputProps={{ maxLength: 300 }} multiline rows={2} variant="outlined" />
        <TextField margin="dense" type="number" label="Hiệu lực (giờ)" value={form.ttl_hours} onChange={set('ttl_hours')} inputProps={{ min: 1, max: 720 }} variant="outlined" />
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Hủy</Button>
        <Button color="primary" variant="contained" onClick={submit}>Duyệt khôi phục</Button>
      </DialogActions>
    </Dialog>
  );
}

export default function MqttIdentityGuard() {
  const [data, setData] = React.useState({ clients: [], alerts: [], config: null });
  const [error, setError] = React.useState(null);
  const [loadedAt, setLoadedAt] = React.useState(null);
  const [filter, setFilter] = React.useState('attention');
  const [search, setSearch] = React.useState('');
  const [detail, setDetail] = React.useState(null);
  const [recovery, setRecovery] = React.useState(null);

  const load = React.useCallback(() => {
    getMqttIdentityOverview()
      .then((result) => { setData(result || { clients: [], alerts: [] }); setError(null); setLoadedAt(new Date()); })
      .catch((e) => setError('Không tải được trạng thái danh tính: ' + errorText(e)));
  }, []);

  React.useEffect(() => {
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  const openDetail = React.useCallback((clientId) => {
    getMqttIdentity(clientId)
      .then((d) => setDetail(d))
      .catch((e) => Swal.fire({ icon: 'error', title: 'Không tải được lịch sử', text: errorText(e) }));
  }, []);

  const refresh = (clientId) => { load(); if (detail && detail.clientId === clientId) openDetail(clientId); };

  const quarantine = async (clientId) => {
    const a = await Swal.fire({
      title: 'Cách ly ' + clientId + '?',
      html: 'Mọi phiên đang kết nối bị ngắt; kết nối mới và gia hạn chứng chỉ bị từ chối cho đến khi bỏ cách ly hoặc xác nhận bị lộ. Chứng chỉ/key chưa bị thu hồi.<br/><br/>Lý do:',
      input: 'text', inputAttributes: { maxlength: 200 }, inputValue: 'Nghi sao chép danh tính',
      icon: 'warning', showCancelButton: true, confirmButtonText: 'Cách ly', cancelButtonText: 'Hủy',
    });
    if (!a.isConfirmed) return;
    try {
      const out = (await quarantineMqttIdentity(clientId, a.value)).data;
      Swal.fire({ icon: 'success', title: 'Đã cách ly', text: (out.disconnected || 0) + ' phiên đã bị ngắt.' });
      refresh(clientId);
    } catch (e) { /* reported by httpPostData */ }
  };

  const release = async (clientId) => {
    const a = await Swal.fire({
      title: 'Bỏ cách ly ' + clientId + '?', html: 'Dùng khi đã kết luận là báo động nhầm (thiết bị thật chỉ kết nối lại). Ghi chú:',
      input: 'text', inputAttributes: { maxlength: 200 }, showCancelButton: true, confirmButtonText: 'Bỏ cách ly', cancelButtonText: 'Hủy',
    });
    if (!a.isConfirmed) return;
    try { await releaseMqttIdentity(clientId, a.value || null); refresh(clientId); } catch (e) { /* reported */ }
  };

  const compromise = async (clientId) => {
    const a = await Swal.fire({
      title: 'Xác nhận ' + clientId + ' bị lộ?',
      html: '<b>Không thể hoàn tác.</b> Chứng chỉ (kể cả cert trong thời gian chuyển tiếp) bị thu hồi, HMAC key và mật khẩu MQTT bị xóa, mọi phiên bị ngắt, '
        + 'kết nối mới bị chặn. Thiết bị thật chỉ hoạt động lại sau khi được xác minh và cấp danh tính mới.<br/><br/>Gõ lại <b>' + escapeHtml(clientId) + '</b> để xác nhận:',
      input: 'text', icon: 'error', showCancelButton: true, confirmButtonText: 'Thu hồi', cancelButtonText: 'Hủy', confirmButtonColor: '#c62828',
      inputValidator: (v) => (v === clientId ? null : 'Client ID không khớp'),
    });
    if (!a.isConfirmed) return;
    try {
      const out = (await compromiseMqttIdentity(clientId, 'key_compromise', a.value)).data;
      Swal.fire({
        icon: out.provisioningError ? 'warning' : 'success',
        title: 'Đã thu hồi danh tính',
        html: (out.broker.revokedFingerprints || []).length + ' chứng chỉ bị thu hồi, ' + (out.broker.disconnected || 0) + ' phiên bị ngắt.'
          + (out.provisioningError ? '<br/>Thu hồi phía PKI/CSDL đang chờ (sẽ tự thử lại): ' + escapeHtml(out.provisioningError.message) : ''),
      });
      refresh(clientId);
    } catch (e) { /* reported */ }
  };

  const reissue = (d) => {
    const reg = d && d.registration;
    const acl = reg && reg.acl ? reg.acl : null;
    const q = new URLSearchParams({ mqtt_id: d.clientId });
    if (reg && reg.label) q.set('content', reg.label);
    if (acl && acl.publish && acl.publish[0]) q.set('mqtt_pub', acl.publish[0]);
    if (acl && acl.subscribe && acl.subscribe[0]) q.set('mqtt_sub', acl.subscribe[0]);
    Swal.fire({
      icon: 'info', title: 'Cấp lại danh tính ' + d.clientId,
      html: 'Trang "Chứng chỉ device" sẽ tạo <b>key, chứng chỉ và HMAC key mới</b> và ghi trực tiếp vào thiết bị qua hotspot của nó '
        + '(cần cầm thiết bị thật). Đặt <b>mật khẩu MQTT mới</b>, không dùng lại mật khẩu cũ. Bản sao giữ key cũ sẽ không kết nối được.',
      showCancelButton: true, confirmButtonText: 'Mở trang cấp chứng chỉ', cancelButtonText: 'Hủy',
    }).then((r) => { if (r.isConfirmed) window.location.hash = '#/mqtt_device_certificate?' + q.toString(); });
  };

  const acknowledge = async (alert) => {
    const a = await Swal.fire({ title: 'Đánh dấu đã xem cảnh báo?', input: 'text', inputPlaceholder: 'Ghi chú (tùy chọn)', showCancelButton: true, confirmButtonText: 'Đã xem', cancelButtonText: 'Hủy' });
    if (!a.isConfirmed) return;
    try { await acknowledgeMqttIdentityAlert(alert.id, a.value || null); refresh(alert.clientId); } catch (e) { /* reported */ }
  };

  const actions = (clientId, status, d) => (
    <>
      <Button size="small" onClick={() => openDetail(clientId)}>Lịch sử</Button>
      {status === 'active' && <Button size="small" style={{ color: '#ed6c02' }} onClick={() => quarantine(clientId)}>Cách ly</Button>}
      {status === 'quarantined' && <Button size="small" onClick={() => release(clientId)}>Bỏ cách ly</Button>}
      {(status === 'active' || status === 'quarantined') && <Button size="small" style={{ color: '#c62828' }} onClick={() => compromise(clientId)}>Thu hồi</Button>}
      {status === 'compromised' && <Button size="small" style={{ color: '#6a1b9a' }} onClick={() => setRecovery(clientId)}>Duyệt khôi phục</Button>}
      {status === 'recovering' && d && <Button size="small" color="primary" onClick={() => reissue(d)}>Cấp lại danh tính</Button>}
      {status === 'recovering' && !d && <Button size="small" color="primary" onClick={() => openDetail(clientId)}>Cấp lại…</Button>}
    </>
  );

  const clients = (data.clients || []).slice().sort((a, b) => (b.openAlerts - a.openAlerts) || (a.clientId < b.clientId ? -1 : 1));
  const shown = clients.filter((c) => matches(c, filter, search));
  const alerts = data.alerts || [];
  const count = (fn) => clients.filter(fn).length;

  return (
    <Paper style={{ padding: 16 }}>
      <Typography variant="h6">Danh tính thiết bị MQTT</Typography>
      <Typography variant="body2" color="textSecondary" gutterBottom>
        Broker không ngắt phiên đang kết nối khi có kết nối mới trùng clientId: kết nối mới bị từ chối, ghi lại và cảnh báo.
        Phiên cũ đã treo (quá {data.config ? data.config.staleFactor : 1.5}× keepalive) được thay thế bình thường (thiết bị khởi động lại, đổi mạng).
        Tự cách ly: {data.config && data.config.autoQuarantine ? 'BẬT' : 'tắt'} · Challenge-response: {data.config ? data.config.challengeMode : '—'}
        {loadedAt ? ' · cập nhật ' + loadedAt.toLocaleTimeString('vi-VN') : ''}.
      </Typography>
      {error && <Typography style={{ color: '#c62828', margin: '8px 0' }}>{error}</Typography>}

      {alerts.length > 0 && (
        <Paper variant="outlined" style={{ padding: 12, margin: '8px 0', borderColor: '#c62828', background: '#fdecea' }}>
          <Typography style={{ color: '#c62828', fontWeight: 600 }}>Cảnh báo nghi sao chép danh tính ({alerts.length})</Typography>
          <Typography variant="caption" display="block" gutterBottom>
            Key bị sao chép vẫn qua mọi kiểm tra mật mã; các cảnh báo là bằng chứng hành vi. Phiên đang chạy có thể là bản sao, thiết bị bị từ chối có thể là thiết bị thật: xem lịch sử địa chỉ trước khi quyết định.
          </Typography>
          <Table size="small">
            <TableBody>
              {alerts.map((a) => (
                <TableRow key={a.id}>
                  <TableCell><b>{a.clientId}</b></TableCell>
                  <TableCell style={{ color: SEVERITY_COLOR[a.severity] }}>{REASONS[a.reason] || a.reason}</TableCell>
                  <TableCell><Typography variant="caption">{a.evidence && a.evidence.note}</Typography></TableCell>
                  <TableCell><Tooltip title={(a.evidence && a.evidence.fingerprints || []).join(', ')}><Typography variant="caption">Địa chỉ: {(a.evidence && a.evidence.addresses || []).join(', ') || '—'}</Typography></Tooltip></TableCell>
                  <TableCell style={{ whiteSpace: 'nowrap' }}><Typography variant="caption">{fmt(a.firstAt)} → {fmt(a.lastAt)} ({a.count}×)</Typography></TableCell>
                  <TableCell align="right" style={{ whiteSpace: 'nowrap' }}>
                    <Button size="small" onClick={() => acknowledge(a)}>Đã xem</Button>
                    {actions(a.clientId, (clients.find((c) => c.clientId === a.clientId) || { status: 'active' }).status)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Paper>
      )}

      <Grid container spacing={2} style={{ margin: '4px 0 8px' }}>
        <Grid item><Chip label={'Tổng: ' + clients.length} /></Grid>
        <Grid item><Chip label={'Online: ' + count((c) => c.online)} /></Grid>
        <Grid item><Chip label={'Cách ly: ' + count((c) => c.status === 'quarantined')} style={{ background: count((c) => c.status === 'quarantined') ? '#fff3e0' : undefined }} /></Grid>
        <Grid item><Chip label={'Đã thu hồi: ' + count((c) => c.status === 'compromised' || c.status === 'recovering')} /></Grid>
      </Grid>

      <Grid container spacing={2} alignItems="center">
        <Grid item xs={12} sm={4}>
          <TextField fullWidth size="small" label="Tìm client" value={search} onChange={(e) => setSearch(e.target.value)} variant="outlined" />
        </Grid>
        <Grid item xs={12} sm={3}>
          <TextField fullWidth select size="small" label="Lọc" value={filter} onChange={(e) => setFilter(e.target.value)} variant="outlined">
            {FILTERS.map((f) => <MenuItem key={f.value} value={f.value}>{f.label}</MenuItem>)}
          </TextField>
        </Grid>
        <Grid item><Button variant="outlined" onClick={load}>Làm mới</Button></Grid>
      </Grid>

      <TableContainer style={{ marginTop: 12 }}>
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell>Client ID</TableCell>
              <TableCell>Trạng thái</TableCell>
              <TableCell>Online</TableCell>
              <TableCell>Sự kiện gần nhất</TableCell>
              <TableCell>24h: kết nối / trùng / thay phiên / bị chặn / challenge lỗi</TableCell>
              <TableCell>Cảnh báo</TableCell>
              <TableCell align="right">Thao tác</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {shown.map((c) => (
              <TableRow key={c.clientId} style={needsAttention(c) ? { background: '#fffaf0' } : undefined}>
                <TableCell>{c.clientId}</TableCell>
                <TableCell><StatusChip status={c.status} /></TableCell>
                <TableCell>{c.online ? <Tooltip title={'Từ ' + fmt(c.session.connectedAt) + ', hoạt động ' + fmt(c.session.lastActivityAt)}><span>● {c.session.remote || ''}</span></Tooltip> : '—'}</TableCell>
                <TableCell>{c.lastEvent ? (EVENTS[c.lastEvent.type] || c.lastEvent.type) + ' · ' + fmt(c.lastEvent.at) : '—'}</TableCell>
                <TableCell>{c.last24h.connected} / {c.last24h.duplicates} / {c.last24h.takeovers} / {c.last24h.blocked} / {c.last24h.challengeFailures}</TableCell>
                <TableCell style={{ color: c.openAlerts ? '#c62828' : undefined, fontWeight: c.openAlerts ? 600 : 400 }}>{c.openAlerts || '—'}</TableCell>
                <TableCell align="right" style={{ whiteSpace: 'nowrap' }}>{actions(c.clientId, c.status)}</TableCell>
              </TableRow>
            ))}
            {!shown.length && <TableRow><TableCell colSpan={7} align="center">Không có client nào khớp bộ lọc.</TableCell></TableRow>}
          </TableBody>
        </Table>
      </TableContainer>

      {detail && (
        <Dialog open onClose={() => setDetail(null)} maxWidth="lg" fullWidth>
          <DialogTitle>{detail.clientId} <StatusChip status={detail.status} /></DialogTitle>
          <DialogContent>
            <Typography variant="body2">
              {detail.since ? 'Từ ' + fmt(detail.since) + (detail.by ? ' bởi ' + detail.by : '') + (detail.reason ? ' — ' + detail.reason : '') : 'Chưa từng bị cách ly/thu hồi.'}
              {detail.generation ? ' · Thế hệ danh tính: ' + detail.generation : ''}
            </Typography>
            {detail.recovery && (
              <Typography variant="body2">
                Khôi phục: {detail.recovery.method} {detail.recovery.reference || ''} · duyệt bởi {detail.recovery.approvedBy} · hết hạn {fmt(detail.recovery.expiresAt)}
                {detail.recoveryExpired ? ' (ĐÃ HẾT HẠN)' : ''}
              </Typography>
            )}
            {detail.registration && (
              <Typography variant="body2">
                Cert đăng ký: <Typography variant="caption" component="span">{detail.registration.fingerprint256 || '(không có)'}</Typography>
                {detail.registration.acl ? ' · pub ' + (detail.registration.acl.publish || []).join(', ') + ' · sub ' + (detail.registration.acl.subscribe || []).join(', ') : ''}
              </Typography>
            )}
            {detail.session && <Typography variant="body2">Phiên hiện tại: {detail.session.remote} từ {fmt(detail.session.connectedAt)}, keepalive {detail.session.keepalive}s, cert {detail.session.fingerprint}</Typography>}
            <Typography variant="subtitle2" style={{ marginTop: 12 }}>Lịch sử kết nối & sự kiện</Typography>
            <HistoryTable history={detail.history || []} />
            {(detail.changes || []).length > 0 && (
              <>
                <Typography variant="subtitle2" style={{ marginTop: 12 }}>Thay đổi trạng thái</Typography>
                {detail.changes.slice().reverse().map((ch, i) => (
                  <Typography key={i} variant="caption" display="block">{fmt(ch.at)}: {ch.from} → {ch.to} bởi {ch.by} ({ch.reason})</Typography>
                ))}
              </>
            )}
          </DialogContent>
          <DialogActions>
            {actions(detail.clientId, detail.status, detail)}
            <Button onClick={() => setDetail(null)}>Đóng</Button>
          </DialogActions>
        </Dialog>
      )}

      {recovery && <RecoveryDialog clientId={recovery} onClose={() => setRecovery(null)} onDone={() => { const id = recovery; setRecovery(null); Swal.fire('Đã duyệt khôi phục', 'Bấm "Cấp lại danh tính" để cấp key/chứng chỉ mới cho thiết bị đã xác minh.', 'success'); refresh(id); openDetail(id); }} />}
    </Paper>
  );
}

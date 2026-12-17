import React from 'react';
import {
  Button, Chip, Grid, MenuItem, Paper, Table, TableBody, TableCell, TableContainer, TableHead, TableRow,
  TextField, Tooltip, Typography,
} from '@material-ui/core';
import Swal from 'sweetalert2';
import { getMqttCertificates, issueMqttRecoveryTicket, requestMqttCertificateRenewal } from '../../../api/httpBaseUtil';

// Lifetime of every MQTT client certificate (devices, backend services, accounts):
// expiry, renewal state, last error, and the manual actions. Data: web_manager
// GET /api/mqtt-clients/certificates (broker renewal state + provisioning DB).
// Clients renew themselves through the broker renewal gateway; the server never
// holds their private keys, so "Gia hạn" asks the client to renew at its next check.
const REFRESH_MS = 60000;
const WARN_DAYS = 30;

const STATES = {
  ok: { label: 'Còn hạn', color: '#2e7d32' },
  due: { label: 'Đến hạn gia hạn', color: '#ed6c02' },
  requested: { label: 'Đã yêu cầu gia hạn', color: '#0277bd' },
  issued: { label: 'Đã cấp, chờ thiết bị chuyển', color: '#0277bd' },
  switched: { label: 'Đã chuyển sang cert mới', color: '#2e7d32' },
  failed: { label: 'Gia hạn lỗi', color: '#c62828' },
  expired: { label: 'Đã hết hạn', color: '#c62828' },
  recovery_pending: { label: 'Chờ khôi phục', color: '#6a1b9a' },
  missing_at_broker: { label: 'Không có trên broker', color: '#c62828' },
};
const FILTERS = [
  { value: 'all', label: 'Tất cả' },
  { value: 'attention', label: 'Cần chú ý' },
  { value: 'expired', label: 'Đã hết hạn' },
  { value: 'failed', label: 'Lỗi' },
  { value: 'soon', label: 'Hết hạn ≤ ' + WARN_DAYS + ' ngày' },
];

const fmt = (iso) => (iso ? new Date(iso).toLocaleString('vi-VN') : '—');
const errorText = (e) => (e && e.response && e.response.data && e.response.data.error) || (e && e.message) || String(e);

function needsAttention(c) {
  return ['failed', 'expired', 'recovery_pending', 'missing_at_broker'].includes(c.state) ||
    (c.daysLeft != null && c.daysLeft <= WARN_DAYS && c.state !== 'switched' && c.state !== 'issued') ||
    c.in_sync === false;
}

function matches(c, filter, search) {
  const text = (c.clientId + ' ' + (c.label || '') + ' ' + (c.kind || '')).toLowerCase();
  if (search && !text.includes(search.toLowerCase())) return false;
  switch (filter) {
    case 'attention': return needsAttention(c);
    case 'expired': return c.state === 'expired' || c.state === 'recovery_pending';
    case 'failed': return c.state === 'failed' || Boolean(c.lastError);
    case 'soon': return c.daysLeft != null && c.daysLeft <= WARN_DAYS;
    default: return true;
  }
}

function StateChip({ c }) {
  const spec = STATES[c.state] || { label: c.state || '?', color: '#616161' };
  const detail = [];
  if (c.previousValidUntil) detail.push('Cert cũ còn được chấp nhận tới ' + fmt(c.previousValidUntil));
  if (c.issued && c.issued.at) detail.push('Cấp lúc ' + fmt(c.issued.at) + ' (' + (c.issued.operation || '') + ')');
  if (c.switchedAt) detail.push('Chuyển lúc ' + fmt(c.switchedAt));
  if (c.requested) detail.push('Yêu cầu bởi ' + c.requested.by + ' lúc ' + fmt(c.requested.at));
  if (c.recoveryTicket) detail.push('Phiếu khôi phục hết hạn ' + fmt(c.recoveryTicket.expiresAt) + (c.recoveryTicket.usedAt ? ' (đã dùng)' : ''));
  return (
    <Tooltip title={detail.join(' · ') || spec.label}>
      <Chip size="small" label={spec.label} style={{ backgroundColor: spec.color, color: '#fff' }} />
    </Tooltip>
  );
}

function DaysLeft({ c }) {
  if (c.daysLeft == null) return '—';
  const color = c.daysLeft < 0 ? '#c62828' : c.daysLeft <= 7 ? '#c62828' : c.daysLeft <= WARN_DAYS ? '#ed6c02' : 'inherit';
  return <span style={{ color, fontWeight: c.daysLeft <= WARN_DAYS ? 600 : 400 }}>{c.daysLeft < 0 ? 'quá ' + -c.daysLeft + ' ngày' : c.daysLeft + ' ngày'}</span>;
}

export default function MqttCertificateStatus() {
  const [data, setData] = React.useState({ clients: [], events: [] });
  const [error, setError] = React.useState(null);
  const [loadedAt, setLoadedAt] = React.useState(null);
  const [filter, setFilter] = React.useState('attention');
  const [search, setSearch] = React.useState('');

  const load = React.useCallback(() => {
    getMqttCertificates()
      .then((result) => { setData(result || { clients: [] }); setError(null); setLoadedAt(new Date()); })
      .catch((e) => setError('Không tải được trạng thái chứng chỉ: ' + errorText(e)));
  }, []);

  React.useEffect(() => {
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  const requestRenewal = async (c, rotateKey) => {
    const confirm = await Swal.fire({
      title: 'Gia hạn chứng chỉ ' + c.clientId + '?',
      html: rotateKey
        ? 'Thiết bị / dịch vụ sẽ <b>tạo private key mới</b> và xin chứng chỉ mới ở lần kiểm tra kế tiếp. Cert cũ vẫn được chấp nhận đến khi nó kết nối bằng cert mới hoặc hết thời gian chuyển tiếp.'
        : 'Thiết bị / dịch vụ sẽ xin chứng chỉ mới ở lần kiểm tra kế tiếp (giữ chính sách key hiện tại).',
      icon: 'question', showCancelButton: true, confirmButtonText: 'Gia hạn', cancelButtonText: 'Hủy',
    });
    if (!confirm.isConfirmed) return;
    try {
      await requestMqttCertificateRenewal(c.clientId, rotateKey ? true : null);
      Swal.fire({ icon: 'success', title: 'Đã gửi yêu cầu', text: c.clientId + ' sẽ gia hạn ở lần kiểm tra kế tiếp (thiết bị phải online).' });
      load();
    } catch (e) {
      Swal.fire({ icon: 'error', title: 'Không gửi được yêu cầu', text: errorText(e) });
    }
  };

  const recover = async (c) => {
    const answer = await Swal.fire({
      title: 'Khôi phục ' + c.clientId,
      html: 'Cấp <b>một</b> phiếu khôi phục cho đúng chứng chỉ đã hết hạn (fingerprint đang đăng ký). Thiết bị dùng phiếu này để xin chứng chỉ mới qua kênh khôi phục; cert bị thu hồi không thể khôi phục.<br/><br/>Hiệu lực phiếu (giờ):',
      input: 'number', inputValue: 72, inputAttributes: { min: 1, max: 720 },
      showCancelButton: true, confirmButtonText: 'Cấp phiếu', cancelButtonText: 'Hủy',
      inputValidator: (v) => (Number.isInteger(Number(v)) && v >= 1 && v <= 720 ? null : 'Từ 1 đến 720 giờ'),
    });
    if (!answer.isConfirmed) return;
    try {
      const ticket = (await issueMqttRecoveryTicket(c.clientId, Number(answer.value))).data;
      Swal.fire({
        icon: 'success', title: 'Đã cấp phiếu khôi phục',
        html: 'Hết hạn: ' + fmt(ticket.expiresAt) + '<br/>Nếu thiết bị không tự khôi phục (đã mất key, quá cửa sổ khôi phục), hãy cấp lại chứng chỉ ở trang "Chứng chỉ device".',
      });
      load();
    } catch (e) {
      Swal.fire({ icon: 'error', title: 'Không cấp được phiếu', text: errorText(e) });
    }
  };

  const clients = (data.clients || []).slice().sort((a, b) => (a.daysLeft == null ? 1e9 : a.daysLeft) - (b.daysLeft == null ? 1e9 : b.daysLeft));
  const shown = clients.filter((c) => matches(c, filter, search));
  const count = (fn) => clients.filter(fn).length;
  const expired = count((c) => c.state === 'expired' || c.state === 'recovery_pending');
  const failed = count((c) => c.state === 'failed');
  const soon = count((c) => c.daysLeft != null && c.daysLeft >= 0 && c.daysLeft <= WARN_DAYS && !['issued', 'switched'].includes(c.state));
  const drift = count((c) => c.in_sync === false);

  return (
    <Paper style={{ padding: 16 }}>
      <Typography variant="h6">Hạn chứng chỉ MQTT</Typography>
      <Typography variant="body2" color="textSecondary" gutterBottom>
        Thiết bị và dịch vụ tự gia hạn trước hạn qua broker; trang tự làm mới mỗi {REFRESH_MS / 1000} giây
        {loadedAt ? ' (lần cuối ' + loadedAt.toLocaleTimeString('vi-VN') + ')' : ''}.
      </Typography>

      {error && <Typography style={{ color: '#c62828', margin: '8px 0' }}>{error}</Typography>}
      {(expired > 0 || failed > 0 || drift > 0) && (
        <Paper variant="outlined" style={{ padding: 12, margin: '8px 0', borderColor: '#c62828', background: '#fdecea' }}>
          <Typography style={{ color: '#c62828', fontWeight: 600 }}>
            Cảnh báo: {expired} chứng chỉ đã hết hạn, {failed} lần gia hạn lỗi{drift ? ', ' + drift + ' client lệch giữa DB và broker' : ''}.
          </Typography>
          <Typography variant="body2">Chứng chỉ hết hạn không thể tự gia hạn: dùng "Khôi phục" hoặc cấp lại chứng chỉ cho thiết bị.</Typography>
        </Paper>
      )}

      <Grid container spacing={2} style={{ margin: '4px 0 8px' }}>
        <Grid item><Chip label={'Tổng: ' + clients.length} /></Grid>
        <Grid item><Chip label={'Sắp hết hạn: ' + soon} style={{ background: soon ? '#fff3e0' : undefined }} /></Grid>
        <Grid item><Chip label={'Hết hạn: ' + expired} style={{ background: expired ? '#fdecea' : undefined }} /></Grid>
        <Grid item><Chip label={'Lỗi: ' + failed} style={{ background: failed ? '#fdecea' : undefined }} /></Grid>
      </Grid>

      <Grid container spacing={2} alignItems="center">
        <Grid item xs={12} sm={4}>
          <TextField fullWidth size="small" label="Tìm client / tên" value={search} onChange={(e) => setSearch(e.target.value)} variant="outlined" />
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
              <TableCell>Tên</TableCell>
              <TableCell>Loại</TableCell>
              <TableCell>Hết hạn</TableCell>
              <TableCell>Còn lại</TableCell>
              <TableCell>Gia hạn từ</TableCell>
              <TableCell>Trạng thái</TableCell>
              <TableCell>Lỗi gần nhất</TableCell>
              <TableCell>Kết nối gần nhất</TableCell>
              <TableCell align="right">Thao tác</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {shown.map((c) => {
              const err = c.lastError || (c.reported && c.reported.error ? { code: 'client', message: c.reported.error, at: c.reported.at } : null);
              const expiredNow = c.state === 'expired' || c.state === 'recovery_pending';
              return (
                <TableRow key={c.clientId} style={needsAttention(c) ? { background: '#fffaf0' } : undefined}>
                  <TableCell><Tooltip title={c.fingerprint256 || ''}><span>{c.clientId}</span></Tooltip></TableCell>
                  <TableCell>{c.label || '—'}</TableCell>
                  <TableCell>{c.kind || '—'}</TableCell>
                  <TableCell>{fmt(c.notAfter)}</TableCell>
                  <TableCell><DaysLeft c={c} /></TableCell>
                  <TableCell>{fmt(c.renewAfter)}</TableCell>
                  <TableCell><StateChip c={c} />{c.in_sync === false && <Typography variant="caption" style={{ color: '#c62828', display: 'block' }}>DB ≠ broker</Typography>}</TableCell>
                  <TableCell style={{ maxWidth: 260 }}>
                    {err ? <Tooltip title={fmt(err.at)}><Typography variant="caption" style={{ color: '#c62828' }}>{err.code}: {err.message}</Typography></Tooltip> : '—'}
                  </TableCell>
                  <TableCell>{fmt(c.lastSeenAt)}</TableCell>
                  <TableCell align="right" style={{ whiteSpace: 'nowrap' }}>
                    {!expiredNow && <Button size="small" color="primary" onClick={() => requestRenewal(c, false)}>Gia hạn</Button>}
                    {!expiredNow && <Button size="small" onClick={() => requestRenewal(c, true)}>Đổi key</Button>}
                    {expiredNow && <Button size="small" style={{ color: '#6a1b9a' }} onClick={() => recover(c)}>Khôi phục</Button>}
                  </TableCell>
                </TableRow>
              );
            })}
            {!shown.length && (
              <TableRow><TableCell colSpan={10} align="center">Không có chứng chỉ nào khớp bộ lọc.</TableCell></TableRow>
            )}
          </TableBody>
        </Table>
      </TableContainer>
    </Paper>
  );
}

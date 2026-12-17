'use strict';
/**
 * Quyền trên một thiết bị (mqtt_microservice) và ánh xạ sang ACL broker.
 *
 * Vai trò (cao -> thấp):
 *   owner    chủ sở hữu duy nhất: mọi quyền, chuyển chủ, xóa
 *   manager  mời / thu hồi control và view, gán phòng
 *   control  điều khiển (com 1, lịch, hẹn giờ, scene/automation), đọc trạng thái
 *   view     chỉ đọc trạng thái
 *
 * Tài khoản = khóa "admin_<id>" | "customer_<id>" (như mqtt_microservice.mqtt_user).
 * Danh tính MQTT của tài khoản: clientId "acc_<khóa>" (vd acc_customer_5). Rule ACL
 * của nó được tính lại từ toàn bộ quyền đang hiệu lực mỗi lần thay đổi:
 *   view trở lên    -> subscribe topic publish của thiết bị (pub_c/<id>)
 *   control trở lên -> publish  topic subscribe của thiết bị (sub_c/<id>)
 * Broker (MqttBroker1885.js) lấy rule CUỐI CÙNG khớp danh tính, không gộp, nên mỗi
 * tài khoản chỉ có đúng một rule.
 */
const ROLES = ['view', 'control', 'manager', 'owner'];
const RANK = Object.fromEntries(ROLES.map((r, i) => [r, i + 1]));
const INVITABLE = ['view', 'control', 'manager'];
const ACCOUNT_KEY = /^(admin|customer)_\d{1,10}$/;

const rank = (role) => RANK[role] || 0;
const atLeast = (role, min) => rank(role) >= rank(min);

function accountKey(type, userId) {
  const key = String(type) + '_' + String(userId);
  if (!ACCOUNT_KEY.test(key)) throw new Error('Tài khoản không hợp lệ: ' + key);
  return key;
}

function accountClientId(key) {
  if (!ACCOUNT_KEY.test(key)) throw new Error('Tài khoản không hợp lệ: ' + key);
  return 'acc_' + key;
}

// Who may invite whom: owner -> manager/control/view; manager -> control/view.
function canInvite(actorRole, inviteRole) {
  if (!INVITABLE.includes(inviteRole)) return false;
  if (actorRole === 'owner') return true;
  return actorRole === 'manager' && rank(inviteRole) < rank('manager');
}

// Who may revoke a member: owner -> anyone but itself; manager -> control/view.
// Anyone may leave (revoke itself) except the owner, who must transfer first.
function canRevoke(actorRole, targetRole, self) {
  if (targetRole === 'owner') return false;
  if (self) return true;
  if (actorRole === 'owner') return true;
  return actorRole === 'manager' && rank(targetRole) < rank('manager');
}

/**
 * accessRows: [{mqtt_microservice_id, role, mqtt_pub, mqtt_sub, mqtt_id}] active for one account.
 * Returns the ACL rule fields {publish, subscribe, devices}.
 */
function buildAccountRule(accessRows) {
  const publish = new Set();
  const subscribe = new Set();
  const devices = [];
  for (const row of accessRows) {
    if (!atLeast(row.role, 'view')) continue;
    if (row.mqtt_pub) subscribe.add(row.mqtt_pub);
    if (atLeast(row.role, 'control') && row.mqtt_sub) publish.add(row.mqtt_sub);
    devices.push({ mqtt_microservice_id: row.mqtt_microservice_id, clientId: row.mqtt_id, role: row.role });
  }
  const sortById = (a, b) => a.mqtt_microservice_id - b.mqtt_microservice_id;
  return { publish: [...publish].sort(), subscribe: [...subscribe].sort(), devices: devices.sort(sortById) };
}

module.exports = { ROLES, INVITABLE, rank, atLeast, accountKey, accountClientId, canInvite, canRevoke, buildAccountRule, ACCOUNT_KEY };

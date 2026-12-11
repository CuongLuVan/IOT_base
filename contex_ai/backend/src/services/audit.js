'use strict';
const { nowIso } = require('../lib/time');

async function audit(db, { userId = null, action, objectType = null, objectId = null, details = null }) {
  await db('audit_logs').insert({
    user_id: userId, action, object_type: objectType, object_id: objectId,
    details: details === null ? null : JSON.stringify(details), created_at: nowIso(),
  });
}
module.exports = { audit };

'use strict';
const crypto = require('crypto');
const uid = (prefix) => `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
module.exports = { uid, uuid: () => crypto.randomUUID() };

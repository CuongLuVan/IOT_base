'use strict';

const { loadOptional } = require('./load');

// Pure JavaScript, no native code. Same major version as the one used by mongodb@6.
const bson = loadOptional('bson', 'db-adapter dependency');

module.exports = bson;

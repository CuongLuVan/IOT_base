'use strict';

/**
 * require('mongoose') replacement (install it under the name "mongoose" with an npm alias).
 *
 *   DB_DRIVER=mongodb (default) -> the real Mongoose, installed as "mongoose-original"
 *   other DB_DRIVER values      -> Mongoose 5 compatible subset over db-adapter (lib/)
 */
const { requireCore } = require('./lib/core');

const { readConfig } = requireCore('config');
const config = readConfig();

if (config.driver === 'mongodb') {
  const { loadOptional } = requireCore('core/load');
  module.exports = loadOptional('mongoose-original', 'DB_DRIVER=mongodb: cài bằng npm install mongoose-original@npm:mongoose@^5.11.8', { from: __dirname });
} else {
  const { Mongoose } = require('./lib/Mongoose');
  module.exports = new Mongoose(config);
}

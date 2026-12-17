'use strict';
module.exports = Object.assign({},
  require('./registry.js'),
  require('./certPolicy.js'),
  require('./api.js'),
  { brokerFiles: require('./brokerFiles.js') },
);

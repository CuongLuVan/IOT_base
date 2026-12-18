'use strict';
module.exports = Object.assign({},
  require('./registry.js'),
  require('./certPolicy.js'),
  require('./api.js'),
  require('./renewalGateway.js'),
  require('./renewalPolicy.js'),
  require('./renewalStore.js'),
  require('./identityGuard.js'),
  require('./identityChallenge.js'),
  { brokerFiles: require('./brokerFiles.js') },
);

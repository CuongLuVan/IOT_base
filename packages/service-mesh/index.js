'use strict';
/**
 * Service-to-service building blocks (no third-party dependencies):
 *  - createRouter        scope-based authorisation of the caller's mTLS identity
 *  - createServiceServer HTTPS server requiring a client certificate from the service CA
 *  - createServiceClient HTTPS + mTLS JSON client with retry / Idempotency-Key
 *  - createIdempotencyStore  replay of completed requests by Idempotency-Key
 */
module.exports = Object.assign({},
  require('./lib/errors.js'),
  require('./lib/router.js'),
  require('./lib/server.js'),
  require('./lib/client.js'),
  require('./lib/idempotency.js'),
);

'use strict';

/**
 * Error carried across service boundaries as {error: {code, message, details}}.
 * retryable: the same request (same Idempotency-Key) may succeed later.
 */
class ServiceError extends Error {
  constructor(status, code, message, { details = null, retryable = null } = {}) {
    super(message || code);
    this.name = 'ServiceError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryable = retryable == null ? isRetryableStatus(status) : retryable;
  }

  toJSON() {
    return { error: { code: this.code, message: this.message, details: this.details || undefined } };
  }
}

// 0 = no HTTP answer (network error / timeout).
function isRetryableStatus(status) {
  return status === 0 || status === 408 || status === 425 || status === 429 || status >= 500;
}

const badRequest = (message, details) => new ServiceError(400, 'invalid_input', message, { details });
const conflict = (code, message, details) => new ServiceError(409, code, message, { details, retryable: false });
const notFound = (message) => new ServiceError(404, 'not_found', message);

module.exports = { ServiceError, isRetryableStatus, badRequest, conflict, notFound };

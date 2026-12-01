'use strict';

class GatewayError extends Error {
  constructor(message, { code = 'gateway_error', status = 500, details } = {}) {
    super(message);
    this.name = 'GatewayError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

module.exports = { GatewayError };

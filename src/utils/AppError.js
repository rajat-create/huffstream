'use strict';

class AppError extends Error {
  constructor(statusCode, message, details = undefined) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.details = details;
    this.isOperational = true;
    Error.captureStackTrace?.(this, this.constructor);
  }

  static badRequest(message, details) {
    return new AppError(400, message, details);
  }

  static notFound(message = 'Resource not found') {
    return new AppError(404, message);
  }

  static conflict(message = 'Resource conflict') {
    return new AppError(409, message);
  }

  static payloadTooLarge(message = 'Uploaded file exceeds maximum allowed size') {
    return new AppError(413, message);
  }

  static serviceUnavailable(message = 'Service temporarily unavailable') {
    return new AppError(503, message);
  }
}

module.exports = { AppError };

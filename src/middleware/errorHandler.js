'use strict';

const { AppError } = require('../utils/AppError');

function notFoundHandler(req, _res, next) {
  next(AppError.notFound(`Route not found: ${req.method} ${req.originalUrl}`));
}

function errorHandler(err, _req, res, _next) {
  if (res.headersSent) {
    res.end();
    return;
  }

  let statusCode = 500;
  let message = 'Internal server error';
  let details;

  if (err instanceof AppError) {
    statusCode = err.statusCode;
    message = err.message;
    details = err.details;
  } else if (err && err.name === 'ValidationError' && err.errors) {
    statusCode = 400;
    message = 'Validation failed';
    details = Object.values(err.errors).map((e) => e.message);
  } else if (err && err.name === 'CastError') {
    statusCode = 400;
    message = `Invalid identifier: ${err.value ?? 'unknown'}`;
  } else if (err && err.code === 11000) {
    statusCode = 409;
    message = 'Duplicate resource conflict';
  } else if (err && err.type === 'entity.parse.failed') {
    statusCode = 400;
    message = 'Invalid JSON request body';
  } else {
    console.error('[error]', err);
  }

  const body = { error: message };
  if (details !== undefined) {
    body.details = details;
  }
  res.status(statusCode).json(body);
}

module.exports = { notFoundHandler, errorHandler };

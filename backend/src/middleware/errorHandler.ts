import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import * as Sentry from '@sentry/node';
import type { ApiResponse } from '@stewra/shared-types';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

export function notFoundHandler(_req: Request, res: Response): void {
  const body: ApiResponse<never> = {
    success: false,
    error: { code: 'NOT_FOUND', message: 'Route not found', details: [] },
  };
  res.status(404).json(body);
}

function isExposedClientError(err: unknown): err is { status: number; expose: true } {
  return (
    typeof err === 'object' &&
    err !== null &&
    'expose' in err &&
    err.expose === true &&
    'status' in err &&
    typeof err.status === 'number' &&
    Number.isInteger(err.status) &&
    err.status >= 400 &&
    err.status < 500
  );
}

// Parser messages can include fragments of the request body, even on login.
function requestErrorMessage(status: number): string {
  switch (status) {
    case 400:
      return 'Invalid request body';
    case 413:
      return 'Request body too large';
    case 415:
      return 'Unsupported media type';
    default:
      return 'Request rejected';
  }
}

/** Render operational and request errors. Report unexpected failures to Sentry. */
export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof AppError) {
    const details = err.details.map((d) => ({ field: d.field, message: d.message }));
    const body: ApiResponse<never> = {
      success: false,
      error: { code: err.code, message: err.message, details },
    };
    res.status(err.statusCode).json(body);
    return;
  }

  if (err instanceof multer.MulterError) {
    const body: ApiResponse<never> = {
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: err.message,
        details: [{ field: err.field ?? 'file', message: err.code }],
      },
    };
    res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json(body);
    return;
  }

  if (isExposedClientError(err)) {
    const body: ApiResponse<never> = {
      success: false,
      error: { code: 'VALIDATION_ERROR', message: requestErrorMessage(err.status), details: [] },
    };
    res.status(err.status).json(body);
    return;
  }

  Sentry.captureException(err);
  logger.error('Unhandled error', { error: err instanceof Error ? err.message : String(err) });
  const body: ApiResponse<never> = {
    success: false,
    error: { code: 'INTERNAL_ERROR', message: 'Something went wrong', details: [] },
  };
  res.status(500).json(body);
}

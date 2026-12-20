import type { RequestHandler } from 'express';
import multer from 'multer';
import { AppError, ValidationError } from '../utils/errors.js';

// Multer's runtime codes include STREAM_DESTROYED ahead of its type declarations.
export function isClientUploadError(error: unknown): error is multer.MulterError {
  if (!(error instanceof multer.MulterError)) return false;
  const code: string = error.code;
  return code !== 'STREAM_DESTROYED';
}

export function acceptUpload(upload: RequestHandler): RequestHandler {
  return (req, res, next) => {
    upload(req, res, (error: unknown) => {
      if (error == null || error instanceof multer.MulterError || error instanceof AppError) {
        next(error);
        return;
      }
      // These routes buffer in memory, so plain errors come from reading or parsing the
      // request. Revisit this before using disk storage, where writes can also fail.
      next(new ValidationError('That upload could not be read'));
    });
  };
}

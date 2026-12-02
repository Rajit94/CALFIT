import { HttpException, Injectable, PayloadTooLargeException } from '@nestjs/common';
import type { CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common';
import { catchError, throwError } from 'rxjs';
import type { Observable } from 'rxjs';
import { importFileRequired, importFileTooLarge } from './member-import-errors.js';

// Errors raised by the upload parser (multer) carry no "code". Every error raised by CALFIT code does.
// Gives the upload errors the import's own codes and passes everything else through unchanged.
export function mapUploadError(error: unknown): unknown {
  if (!(error instanceof HttpException)) return error;
  const body = error.getResponse();
  if (typeof body === 'object' && body !== null && 'code' in body) return error;
  if (error instanceof PayloadTooLargeException) return importFileTooLarge(); // more than 1 MB
  if (error.getStatus() === 400) return importFileRequired(); // wrong field name, several files, broken multipart body
  return error;
}

// Must be listed BEFORE FileInterceptor in @UseInterceptors, so it wraps it.
@Injectable()
export class UploadErrorsInterceptor implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(catchError((error: unknown) => throwError(() => mapUploadError(error))));
  }
}

import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import type { HttpException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { IS_PUBLIC_KEY } from '../auth/public.decorator.js';
import { conflict } from '../gyms/gym-errors.js';
import { MemberImportsController } from './member-imports.controller.js';
import { mapUploadError } from './upload-errors.interceptor.js';

const codeOf = (error: unknown) => ((error as HttpException).getResponse() as { code?: string }).code;

describe('member import routes', () => {
  it('are all protected by the token guard', () => {
    const reflector = new Reflector();
    expect(reflector.get(IS_PUBLIC_KEY, MemberImportsController)).toBeUndefined();
    for (const name of ['template', 'preview', 'import', 'history', 'details'] as const) {
      expect(reflector.get(IS_PUBLIC_KEY, MemberImportsController.prototype[name])).toBeUndefined();
    }
  });
});

describe('mapUploadError', () => {
  it('gives upload-parser errors the import codes', () => {
    expect(codeOf(mapUploadError(new PayloadTooLargeException('File too large')))).toBe('IMPORT_FILE_TOO_LARGE');
    expect(codeOf(mapUploadError(new BadRequestException('Unexpected field')))).toBe('IMPORT_FILE_REQUIRED');
    expect(codeOf(mapUploadError(new BadRequestException('Too many files')))).toBe('IMPORT_FILE_REQUIRED');
  });

  it('passes CALFIT errors and non-HTTP errors through unchanged', () => {
    const ours = conflict('MEMBER_EXISTS', 'x');
    const plain = new Error('boom');
    expect(mapUploadError(ours)).toBe(ours);
    expect(mapUploadError(plain)).toBe(plain);
  });
});

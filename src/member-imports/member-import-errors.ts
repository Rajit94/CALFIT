import {
  BadRequestException,
  NotFoundException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { MAX_DATA_ROWS } from './member-imports.constants.js';

// File-level errors. A file that fails one of these is refused as a whole and nothing is written.
// No message ever repeats a value from the uploaded file.

export const importFileRequired = (): BadRequestException =>
  new BadRequestException({
    code: 'IMPORT_FILE_REQUIRED',
    message: 'Upload one CSV file in the form field "file".',
  });

export const importFileTooLarge = (): PayloadTooLargeException =>
  new PayloadTooLargeException({
    code: 'IMPORT_FILE_TOO_LARGE',
    message: 'The file is larger than 1 MB.',
  });

export const importFileType = (): UnsupportedMediaTypeException =>
  new UnsupportedMediaTypeException({
    code: 'IMPORT_FILE_TYPE',
    message: 'Only CSV files (.csv) can be imported. Excel files must be saved as "CSV UTF-8" first.',
  });

export const importFileEncoding = (): BadRequestException =>
  new BadRequestException({
    code: 'IMPORT_FILE_ENCODING',
    message: 'The file is not UTF-8 text. In Excel, save it as "CSV UTF-8 (Comma delimited)".',
  });

export const importFileMalformed = (row: number): BadRequestException =>
  new BadRequestException({
    code: 'IMPORT_FILE_MALFORMED',
    message: `The file could not be read: check the quotation marks in row ${row}.`,
  });

export const importHeaderInvalid = (message: string): BadRequestException =>
  new BadRequestException({ code: 'IMPORT_HEADER_INVALID', message });

export const importFileEmpty = (): BadRequestException =>
  new BadRequestException({
    code: 'IMPORT_FILE_EMPTY',
    message: 'The file has no member rows under the header row.',
  });

export const importTooManyRows = (): BadRequestException =>
  new BadRequestException({
    code: 'IMPORT_TOO_MANY_ROWS',
    message: `The file has more than ${MAX_DATA_ROWS} member rows. Split it into smaller files.`,
  });

export const importResultsTooLarge = (): BadRequestException =>
  new BadRequestException({
    code: 'IMPORT_RESULTS_TOO_LARGE',
    message: 'The import report for this file would be too large to store. Split it into smaller files.',
  });

export const importNotFound = (): NotFoundException =>
  new NotFoundException({ code: 'IMPORT_NOT_FOUND', message: 'Import not found.' });

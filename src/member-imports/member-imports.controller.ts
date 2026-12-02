import {
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiProduces,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { AuthUser } from '../auth/auth.types.js';
import { ClientInfo } from '../auth/client-info.decorator.js';
import type { ClientDetails } from '../auth/client-info.decorator.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { parseWith } from '../common/validation/parse-with.js';
import type { UploadedCsv } from './import-file.js';
import { MAX_FILE_BYTES, TEMPLATE_FILE_NAME, UPLOAD_FIELD } from './member-imports.constants.js';
import { importHistoryQuerySchema } from './member-imports.schemas.js';
import { MemberImportsService } from './member-imports.service.js';
import { UploadErrorsInterceptor } from './upload-errors.interceptor.js';

// The file stays in memory (no "dest" or "storage" given). Larger files are cut off by multer and answered with 413.
const csvUpload = FileInterceptor(UPLOAD_FIELD, {
  limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 10, parts: 12 },
});

const FILE_BODY = {
  schema: {
    type: 'object',
    required: [UPLOAD_FIELD],
    properties: { [UPLOAD_FIELD]: { type: 'string', format: 'binary', description: 'A .csv file, at most 1 MB' } },
  },
};

const FORMAT_NOTES =
  'Columns: name, phone (required), plan, startDate, dueDate. Header names ignore case. CSV only (UTF-8), at most ' +
  '1 MB and 1,000 member rows; blank lines are ignored. Phone: a 10-digit Indian mobile number, optionally starting ' +
  'with 0, 91 or +91. Dates: YYYY-MM-DD, DD/MM/YYYY or DD-MM-YYYY. plan must name an active plan of this gym ' +
  '(ignoring case); startDate is required with a plan, and dueDate defaults to startDate. Without a plan, the member ' +
  'is added with no fee. The first valid row with a phone number wins; later rows with it are DUPLICATE. Row ' +
  'results never contain names or phone numbers.';

// Every route is protected (no @Public()) and owner only. "template" is declared before ":importId".
@ApiTags('Member imports')
@ApiBearerAuth()
@Controller('gyms/:gymId/member-imports')
export class MemberImportsController {
  constructor(private readonly imports: MemberImportsService) {}

  @Get('template')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', `attachment; filename="${TEMPLATE_FILE_NAME}"`)
  @ApiProduces('text/csv')
  @ApiOperation({
    summary: 'Download the CSV template (owner)',
    description: 'The header row only: name,phone,plan,startDate,dueDate. ' + FORMAT_NOTES,
  })
  @ApiResponse({ status: 200, description: 'A CSV file with the header row.' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  async template(@Param('gymId') gymId: string, @CurrentUser() user: AuthUser): Promise<string> {
    return this.imports.template(user.id, gymId);
  }

  @Post('preview')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(UploadErrorsInterceptor, csvUpload)
  @ApiConsumes('multipart/form-data')
  @ApiBody(FILE_BODY)
  @ApiOperation({
    summary: 'Check a CSV file without importing it (owner)',
    description:
      'Checks the file and every row and writes nothing. Each row is VALID, INVALID (with errors) or DUPLICATE. ' +
      'Works when the gym is read-only or suspended. ' + FORMAT_NOTES,
  })
  @ApiResponse({ status: 200, description: '{ fileName, totalRows, counts: { valid, invalid, duplicate }, rows }' })
  @ApiResponse({
    status: 400,
    description:
      'IMPORT_FILE_REQUIRED, IMPORT_FILE_ENCODING, IMPORT_FILE_MALFORMED, IMPORT_HEADER_INVALID, IMPORT_FILE_EMPTY or IMPORT_TOO_MANY_ROWS',
  })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  @ApiResponse({ status: 413, description: 'IMPORT_FILE_TOO_LARGE' })
  @ApiResponse({ status: 415, description: 'IMPORT_FILE_TYPE' })
  async preview(
    @Param('gymId') gymId: string,
    @UploadedFile() file: UploadedCsv | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    return this.imports.preview(user.id, gymId, file);
  }

  @Post()
  @UseInterceptors(UploadErrorsInterceptor, csvUpload)
  @ApiConsumes('multipart/form-data')
  @ApiBody(FILE_BODY)
  @ApiOperation({
    summary: 'Import members from a CSV file (owner)',
    description:
      'Send the same file again: every row is checked again. Each eligible row is written in its own transaction ' +
      '(membership and optional first fee together). Valid rows are imported as INVITED members without WhatsApp ' +
      'consent; invalid and duplicate rows are skipped. Rows end as IMPORTED, INVALID, DUPLICATE or FAILED. ' +
      FORMAT_NOTES,
  })
  @ApiResponse({ status: 201, description: '{ importId, fileName, status, totalRows, counts: { created, skipped, failed }, rows }' })
  @ApiResponse({
    status: 400,
    description:
      'IMPORT_FILE_REQUIRED, IMPORT_FILE_ENCODING, IMPORT_FILE_MALFORMED, IMPORT_HEADER_INVALID, IMPORT_FILE_EMPTY, ' +
      'IMPORT_TOO_MANY_ROWS or IMPORT_RESULTS_TOO_LARGE',
  })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN, GYM_READ_ONLY or GYM_SUSPENDED' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  @ApiResponse({ status: 413, description: 'IMPORT_FILE_TOO_LARGE' })
  @ApiResponse({ status: 415, description: 'IMPORT_FILE_TYPE' })
  @ApiResponse({ status: 500, description: 'The import stopped; rows imported before the error were kept (see history).' })
  async import(
    @Param('gymId') gymId: string,
    @UploadedFile() file: UploadedCsv | undefined,
    @CurrentUser() user: AuthUser,
    @ClientInfo() client: ClientDetails,
  ) {
    return this.imports.import(user.id, gymId, file, client.ip);
  }

  @Get()
  @ApiOperation({ summary: 'Import history, newest first (owner)', description: 'Page with nextCursor.' })
  @ApiQuery({ name: 'limit', required: false, example: 20 })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiResponse({
    status: 200,
    description:
      '{ items: [{ importId, fileName, status, totalRows, importedRows, failedRows, createdAt, completedAt }], nextCursor }',
  })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  async history(
    @Param('gymId') gymId: string,
    @Query('limit') limit: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    const query = parseWith(importHistoryQuerySchema, { limit, cursor });
    return this.imports.history(user.id, gymId, query);
  }

  @Get(':importId')
  @ApiOperation({ summary: 'One import with its row results (owner)' })
  @ApiResponse({ status: 200, description: 'The import summary, uploadedById, counts and rows.' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND or IMPORT_NOT_FOUND' })
  async details(
    @Param('gymId') gymId: string,
    @Param('importId') importId: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.imports.details(user.id, gymId, importId);
  }
}

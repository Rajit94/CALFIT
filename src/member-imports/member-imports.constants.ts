// Limits and fixed values for the CSV member import.

export const MAX_FILE_BYTES = 1_048_576; // 1 MB
export const MAX_DATA_ROWS = 1000; // non-blank data rows, header excluded
export const MAX_RESULTS_JSON_BYTES = 2 * 1_048_576; // serialized row results stored in member_imports.errors

// Every row result obeys these, so the results of a full file always fit in MAX_RESULTS_JSON_BYTES.
export const MAX_ERRORS_PER_ROW = 6; // one per column plus one for the row as a whole
export const MAX_ERROR_CODE_LENGTH = 40;
export const MAX_ERROR_MESSAGE_LENGTH = 200;
export const MAX_FILE_NAME_LENGTH = 100;

export const UPLOAD_FIELD = 'file';
export const TEMPLATE_FILE_NAME = 'calfit-member-import-template.csv';

// The columns in file order. name and phone are required; the others may be left out of the file entirely.
export const IMPORT_COLUMNS = ['name', 'phone', 'plan', 'startDate', 'dueDate'] as const;
export type ImportColumn = (typeof IMPORT_COLUMNS)[number];
export const REQUIRED_COLUMNS: readonly ImportColumn[] = ['name', 'phone'];

// Excel on Windows reports .csv files as application/vnd.ms-excel; some browsers send text/plain.
export const ALLOWED_MIME_TYPES = ['text/csv', 'application/vnd.ms-excel', 'text/plain'];

export const HISTORY_DEFAULT_LIMIT = 20;
export const HISTORY_MAX_LIMIT = 100;

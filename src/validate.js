// Input validation and sanitizing helpers shared by the REST API and the sockets.
// Every value coming from a client goes through one of these functions.

/** Error whose message is safe to show to the user (HTTP status + socket acks). */
export class AppError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
    this.expose = true;
  }
}

export class ValidationError extends AppError {
  constructor(message) {
    super(message, 400);
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Not found.') {
    super(message, 404);
  }
}

// C0/C1 control characters and Unicode bidi overrides (which could be abused to
// make team names render misleadingly on the big screen).
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F‪-‮⁦-⁩]/g;

/**
 * Normalizes user text: Unicode NFC, strips control characters, trims, collapses
 * whitespace (single-line) or normalizes line breaks (multiline), and enforces a
 * length range counted in characters (code points), matching Postgres char_length().
 */
export function cleanText(value, { field = 'Text', min = 0, max = 200, multiline = false } = {}) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new ValidationError(`${field} must be text.`);
  }
  let s = String(value).normalize('NFC');
  if (multiline) {
    s = s
      .replace(/\r\n?/g, '\n')
      .replace(/\t/g, ' ')
      .replace(CONTROL_CHARS, '')
      .split('\n')
      .map((line) => line.replace(/\s+$/u, ''))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  } else {
    s = s.replace(/[\r\n\t]/g, ' ').replace(CONTROL_CHARS, '').replace(/\s+/gu, ' ').trim();
  }
  const length = [...s].length;
  if (length < min) {
    throw new ValidationError(min === 1 ? `${field} is required.` : `${field} must be at least ${min} characters long.`);
  }
  if (length > max) throw new ValidationError(`${field} must be at most ${max} characters long.`);
  return s;
}

export function cleanInt(value, { field = 'Number', min = -Infinity, max = Infinity } = {}) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n)) throw new ValidationError(`${field} must be a whole number.`);
  if (n < min || n > max) throw new ValidationError(`${field} must be between ${min} and ${max}.`);
  return n;
}

/** Positive integer id (database identity columns). */
export function cleanId(value, field = 'id') {
  const n = typeof value === 'string' && /^\d{1,10}$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(n) || n < 1 || n > 2_147_483_647) throw new ValidationError(`Invalid ${field}.`);
  return n;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function cleanUuid(value, field = 'id') {
  if (!isUuid(value)) throw new ValidationError(`Invalid ${field}.`);
  return value.toLowerCase();
}

/** Team names: single line, 1-24 characters (emoji welcome). */
export function cleanTeamName(value) {
  return cleanText(value, { field: 'Team name', min: 1, max: 24 });
}

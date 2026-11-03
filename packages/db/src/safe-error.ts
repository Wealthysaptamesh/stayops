/**
 * What may reach a log. A failed query carries its bound parameters, and Postgres quotes values in its own messages,
 * so anything from the database is reduced to codes and SQL text. Other messages have contact details masked.
 */
interface ErrorShape {
  name?: string;
  message?: string;
  code?: string;
  routine?: string;
  constraint?: string;
  table?: string;
  column?: string;
  query?: string;
  cause?: unknown;
  stack?: string;
}

const SQLSTATE = /^[0-9A-Z]{5}$/;
const EMAIL = /[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+/g;
const PHONE = /\+?\d[\d\s().-]{6,}\d/g;
const CONNECTION_URL = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]*:[^\s/@]*@/gi;

const mask = (text: string) => text.replace(CONNECTION_URL, '<connection>@').replace(EMAIL, '<email>').replace(PHONE, '<number>');

const frames = (stack: string | undefined) =>
  (stack ?? '')
    .split('\n')
    .filter((line) => line.trimStart().startsWith('at '))
    .slice(0, 8)
    .join('\n');

/** The database error underneath any wrapping, if there is one. */
function databaseError(err: ErrorShape): ErrorShape | undefined {
  for (let e: ErrorShape | undefined = err, depth = 0; e && depth < 5; e = e.cause as ErrorShape | undefined, depth++) {
    if (typeof e.code === 'string' && SQLSTATE.test(e.code)) return e;
  }
  return undefined;
}

/** One line, safe to show or store. */
export function safeErrorMessage(err: unknown): string {
  const e = (err ?? {}) as ErrorShape;
  const db = databaseError(e);
  if (db) return ['database error', db.code, db.routine, db.constraint].filter(Boolean).join(' ');
  if (typeof e.query === 'string') return 'database error';
  return mask(`${e.name ?? 'Error'}: ${e.message ?? String(err)}`);
}

/** The line above plus stack frames, and the SQL text with no values, for an unexpected failure. */
export function safeErrorLog(err: unknown): string {
  const e = (err ?? {}) as ErrorShape;
  const query = typeof e.query === 'string' ? `\nquery: ${e.query.replace(/\s+/g, ' ').trim().slice(0, 300)}` : '';
  const stack = frames(e.stack);
  return `${safeErrorMessage(err)}${query}${stack ? `\n${stack}` : ''}`;
}

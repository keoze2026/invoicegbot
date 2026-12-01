import { appendFileSync, mkdirSync } from 'fs';
import { join } from 'path';

// Every log line goes to the console (captured by pm2) and is appended to
// logs/YYYY-MM-DD.log in the project root.
//
// Line format — one event per line, fields as key=value so they're easy to grep:
//   2026-12-01 09:03:22 EST INFO  invoice.created order=INV-261201-004 amount=25.5 currency=USDTt ...
//
// Days follow America/New_York, the same calendar the order numbers (PREFIX-YYMMDD-NNN)
// use, so every invoice numbered INV-261201-xxx is in logs/2026-12-01.log.

export const LOG_DIR = join(__dirname, '..', 'logs');
const TIME_ZONE = 'America/New_York';

type Level = 'INFO' | 'WARN' | 'ERROR';
export type Fields = Record<string, string | number | boolean | null | undefined>;

const clock = new Intl.DateTimeFormat('en-US', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  timeZoneName: 'short',
});

function now(): { day: string; stamp: string } {
  const parts = clock.formatToParts(new Date());
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
  const day = `${get('year')}-${get('month')}-${get('day')}`;
  return { day, stamp: `${day} ${get('hour')}:${get('minute')}:${get('second')} ${get('timeZoneName')}` };
}

// Bare values stay bare; anything with spaces, quotes or "=" is JSON-quoted so a
// line can always be split back into fields.
function formatValue(value: string | number | boolean): string {
  const s = String(value);
  return /^[^\s"=]+$/.test(s) ? s : JSON.stringify(s);
}

function formatFields(fields: Fields): string {
  return Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}=${formatValue(v as string | number | boolean)}`)
    .join(' ');
}

let fileErrorReported = false;

function writeToFile(day: string, text: string): void {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    appendFileSync(join(LOG_DIR, `${day}.log`), text + '\n');
    fileErrorReported = false;
  } catch (err) {
    // A full disk or bad permissions must never take the bot down; say so once.
    if (!fileErrorReported) {
      fileErrorReported = true;
      console.error(`Could not write log file in ${LOG_DIR}: ${(err as Error).message}`);
    }
  }
}

function write(level: Level, event: string, fields: Fields = {}, err?: unknown): void {
  const { day, stamp } = now();
  const allFields = err === undefined ? fields : { ...fields, ...errorFields(err) };
  const body = formatFields(allFields);
  let text = `${stamp} ${level.padEnd(5)} ${event}${body ? ' ' + body : ''}`;

  // Stack traces go on indented lines after the event so the first line stays greppable.
  if (err instanceof Error && err.stack) {
    const frames = err.stack.split('\n').slice(1).join('\n');
    if (frames) text += '\n' + frames;
  }

  if (level === 'INFO') console.log(text);
  else console.error(text);
  writeToFile(day, text);
}

/** Message and code of an error as log fields, without a stack trace. */
export function errorFields(err: unknown): Fields {
  if (err instanceof Error) {
    const { code, response } = err as Error & { code?: string; response?: { status?: number } };
    return {
      error: err.message,
      type: err.name !== 'Error' ? err.name : undefined,
      code,
      http_status: response?.status,
    };
  }
  return { error: String(err) };
}

export const log = {
  info: (event: string, fields?: Fields) => write('INFO', event, fields),
  warn: (event: string, fields?: Fields) => write('WARN', event, fields),
  /** Pass `err` for unexpected failures: its message, code and stack trace are included. */
  error: (event: string, fields?: Fields, err?: unknown) => write('ERROR', event, fields, err),
};

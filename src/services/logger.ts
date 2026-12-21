/**
 * Structured logging for zen-server.
 *
 * A single logger configuration drives every sink: per-request access lines,
 * startup/shutdown lifecycle messages, and error reporting. By default logs go
 * to stdout as JSON lines (the container-friendly 12-factor default, so Docker
 * and similar platforms capture and rotate them); setting `LOG_DIR` switches to
 * daily-rotated files via pino-roll for bare-metal deployments. Human-readable
 * pretty output is used for interactive development unless disabled.
 *
 * Environment variables:
 * - `LOG_LEVEL`: `trace`, `debug`, `info`, `warn`, `error`, `fatal`, or `silent`.
 *   Defaults to `debug` outside production and `info` in production.
 * - `LOG_DIR`: directory for daily-rotated log files; when unset, logs go to
 *   stdout. If the directory is not writable, the logger falls back to stdout
 *   so startup preflight can report the failure cleanly.
 * - `LOG_RETENTION_DAYS`: number of days of rotated log files to keep; `0` disables
 *   pruning (default: 30).
 * - `LOG_REQUESTS`: set to `false` to suppress per-request access lines.
 * - `LOG_PRETTY`: `true`/`false` to force human-readable output on the stdout
 *   sink; auto-detected (TTY and non-production) otherwise. File output is
 *   always JSON so log shippers can parse it.

 *   Pretty output renders error records as a readable block: type and message
 *   on the base line, stack frames indented below. JSON output keeps the full
 *   structured error.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { pino, type Logger } from 'pino';
import type { ErrorHandler, MiddlewareHandler } from 'hono';
import type { Env } from '../types.js';

/** Resolved logging configuration derived from the environment. */
export interface LoggerConfig {
  /** Effective pino level. */
  level: string;
  /** Directory for daily-rotated log files; undefined means stdout. */
  dir?: string;
  /** Whether the stdout sink uses human-readable formatting. */
  pretty: boolean;
  /** Whether per-request access lines are enabled. */
  requests: boolean;
  /** Number of days of rotated log files to keep; 0 disables pruning. */
  retentionDays: number;
}

/** Options accepted by {@link createLogger}. */
export interface LoggerOptions {
  /** Pino level; invalid or missing values fall back to `info`. */
  level?: string;
  /** Directory for daily-rotated log files; enables the file sink. */
  dir?: string;
  /** Base log file name inside `dir` (default: `zen-server.log`). */
  file?: string;
  /** Days of rotated files to keep (default: 30); 0 keeps everything. */
  retentionDays?: number;
  /** Pretty-print records written to an injected `stream`. */
  pretty?: boolean;
  /** Injection point for tests: write logs to this stream instead of stdout. */
  stream?: Writable;
}

const VALID_LEVELS = new Set(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

const DEFAULT_RETENTION_DAYS = 30;

const LEVEL_LABELS: Record<string, string> = {
  '10': 'TRACE',
  '20': 'DEBUG',
  '30': 'INFO',
  '40': 'WARN',
  '50': 'ERROR',
  '60': 'FATAL',
};

/** Record keys added by pino itself; excluded from pretty-print extras. */
const RESERVED_KEYS = new Set(['time', 'level', 'msg', 'pid', 'hostname', 'v']);

/** Record key pino uses for serialized errors; rendered as a readable block in pretty output. */
const ERR_KEY = 'err';

/**
 * Resolves the logging configuration from environment variables.
 *
 * @param env - Environment to read; defaults to `process.env`.
 * @param isTTY - Whether stdout is an interactive terminal; drives pretty auto-detection.
 * @returns The resolved configuration.
 */
export function resolveLoggerConfig(
  env: NodeJS.ProcessEnv = process.env,
  isTTY: boolean = process.stdout.isTTY === true
): LoggerConfig {
  const explicitLevel = env.LOG_LEVEL?.trim();
  const level =
    explicitLevel && VALID_LEVELS.has(explicitLevel)
      ? explicitLevel
      : env.NODE_ENV === 'production'
        ? 'info'
        : 'debug';
  const dir = env.LOG_DIR?.trim() ? env.LOG_DIR.trim() : undefined;
  const explicitPretty = env.LOG_PRETTY?.trim();
  const pretty =
    !dir &&
    (explicitPretty !== undefined && explicitPretty !== ''
      ? explicitPretty === 'true'
      : isTTY && env.NODE_ENV !== 'production');
  const requests = env.LOG_REQUESTS?.trim() !== 'false';
  const retentionRaw = env.LOG_RETENTION_DAYS?.trim();
  const parsedRetention = retentionRaw ? Number(retentionRaw) : Number.NaN;
  const retentionDays =
    Number.isInteger(parsedRetention) && parsedRetention >= 0
      ? parsedRetention
      : DEFAULT_RETENTION_DAYS;
  return { level, dir, pretty, requests, retentionDays };
}

/**
 * Formats one pino JSON log line into human-readable text.
 *
 * Unparseable input, and valid JSON that is not a plain object (`null`,
 * primitives, arrays), is returned unchanged so nothing is ever mangled. A
 * record carrying a serialized `err` renders as a readable block: the error
 * type and message on the base line, stack frames indented on following lines.
 *
 * @param line - A single serialized pino log line.
 * @returns The pretty-printed line.
 */
export function formatPrettyLine(line: string): string {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return line;
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return line;
  }
  const obj = record as Record<string, unknown>;
  const time = typeof obj.time === 'number' ? formatClock(obj.time) : '';
  const level = LEVEL_LABELS[String(obj.level)] ?? String(obj.level).toUpperCase();
  const msg = typeof obj.msg === 'string' ? escapeControlChars(obj.msg) : '';
  const extras = Object.entries(obj)
    .filter(([key]) => !RESERVED_KEYS.has(key) && key !== ERR_KEY)
    .map(([key, value]) => `${escapeControlChars(key)}=${formatValue(value)}`)
    .join(' ');
  const base = [time, level.padEnd(5), msg, extras].filter((part) => part !== '').join(' ');
  return obj[ERR_KEY] === undefined ? base : `${base}\n${formatErrorValue(obj[ERR_KEY])}`;
}

/** Formats an epoch-milliseconds timestamp as local `HH:MM:SS.mmm`. */
function formatClock(epochMs: number): string {
  const date = new Date(epochMs);
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(
    date.getMilliseconds(),
    3
  )}`;
}

/** Matches control characters (newlines, tabs, C0/C1) that would break the one-line pretty format. */
// eslint-disable-next-line no-control-regex -- intentional: matches control chars to escape them in the pretty sink
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F-\u009F]/g;

/** Escapes control characters so a value can never break the one-line pretty format. */
function escapeControlChars(value: string): string {
  return value.replace(CONTROL_CHARACTERS, (char) => {
    switch (char) {
      case '\n':
        return '\\n';
      case '\r':
        return '\\r';
      case '\t':
        return '\\t';
      default:
        return `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`;
    }
  });
}

/** Renders a record value for pretty output; objects are JSON-encoded. */
function formatValue(value: unknown): string {
  if (typeof value === 'string') return escapeControlChars(value);
  if (value === null || typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/**
 * Renders a serialized error record readably for the pretty sink: the error
 * type and message on one line, then stack frames (indented by Node itself)
 * on following lines. Non-object values fall back to {@link formatValue} so
 * nothing is ever mangled.
 *
 * The type, message, and stack frames are escaped, and stack lines that
 * duplicate a message line are dropped, so error content can never forge
 * extra log lines.
 */
function formatErrorValue(value: unknown): string {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return formatValue(value);
  }
  const obj = value as Record<string, unknown>;
  const name = typeof obj.type === 'string' && obj.type !== '' ? obj.type : 'Error';
  const message =
    typeof obj.message === 'string' ? obj.message : typeof obj.msg === 'string' ? obj.msg : '';
  // Node embeds the message verbatim in the stack header, so message lines are
  // dropped from the frames as well: an error message can never forge log lines.
  const messageLines = new Set(message.split('\n'));
  const headerLine = (message === '' ? name : `${name}: ${message}`).split('\n')[0] ?? name;
  const head =
    message === ''
      ? escapeControlChars(name)
      : `${escapeControlChars(name)}: ${escapeControlChars(message)}`;
  const frames = (typeof obj.stack === 'string' ? obj.stack.split('\n') : []).filter(
    (frame, index) =>
      !(index === 0 && frame.trim() === headerLine) && !messageLines.has(frame.trim())
  );
  return [head, ...frames.map((frame) => escapeControlChars(frame))].join('\n');
}
/**
 * Stream wrapper that reformats pino JSON lines into readable text before
 * forwarding them to the destination stream.
 *
 * Buffers partial lines across `_write` chunks (decoding multi-byte UTF-8 with
 * `StringDecoder`) and flushes any trailing remainder in `_final`, so a log
 * line split across writes is never emitted half-formatted. Honours the
 * destination's backpressure by waiting for `drain` before signalling the next
 * write.
 */
export class PrettyStream extends Writable {
  #destination: Writable;
  #decoder = new StringDecoder('utf8');
  #remainder = '';

  constructor(destination: Writable) {
    super();
    this.#destination = destination;
  }

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ): void {
    const text = this.#remainder + (typeof chunk === 'string' ? chunk : this.#decoder.write(chunk));
    const lines = text.split('\n');
    this.#remainder = lines.pop() ?? '';
    let needsDrain = false;
    for (const line of lines) {
      if (line.length > 0) {
        if (!this.#destination.write(`${formatPrettyLine(line)}\n`)) {
          needsDrain = true;
        }
      }
    }
    if (needsDrain) {
      this.#destination.once('drain', () => callback());
    } else {
      callback();
    }
  }

  override _final(callback: (error?: Error | null) => void): void {
    const tail = this.#remainder + this.#decoder.end();
    this.#remainder = '';
    if (tail.length > 0) {
      this.#destination.write(`${formatPrettyLine(tail)}\n`);
    }
    callback();
  }
}

/**
 * Verifies that `dir` can be used as a log directory: it is created when
 * missing, must resolve to a directory (not a file), and must be writable.
 *
 * @param dir - Directory path to verify.
 * @returns True when the directory is usable as a log sink.
 */
function isWritableDir(dir: string): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.statSync(dir).isDirectory()) return false;
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates a logger for the given options.
 *
 * Sink selection: an injected `stream` wins (test seam), then `dir` selects the
 * daily-rotated file sink, and stdout is the fallback. File output is always
 * JSON; pretty formatting applies to stream/stdout sinks only. When `dir` is
 * set but is not a writable directory, the logger falls back to stdout rather
 * than throwing, so startup preflight (`checkLogDir`) can report the failure
 * cleanly.
 *
 * @param options - Logger configuration.
 * @returns A configured pino logger.
 */

export function createLogger(options: LoggerOptions = {}): Logger {
  const level = options.level && VALID_LEVELS.has(options.level) ? options.level : 'info';
  if (options.stream) {
    return pino({ level }, options.pretty ? new PrettyStream(options.stream) : options.stream);
  }
  if (options.dir && isWritableDir(options.dir)) {
    const rawRetention = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
    const retentionDays =
      Number.isInteger(rawRetention) && rawRetention >= 0 ? rawRetention : DEFAULT_RETENTION_DAYS;
    return pino({
      level,
      transport: {
        target: 'pino-roll',
        options: {
          file: path.join(options.dir, options.file ?? 'zen-server.log'),
          frequency: 'daily',
          dateFormat: 'yyyy-MM-dd',
          mkdir: true,
          limit:
            retentionDays > 0 ? { count: retentionDays, removeOtherLogFiles: true } : undefined,
        },
      },
    });
  }
  return pino({ level }, options.pretty ? new PrettyStream(process.stdout) : process.stdout);
}

/** Options for {@link requestLoggingMiddleware}. */
export interface RequestLoggingOptions {
  /** Request paths to leave out of access logging (exact match), e.g. health probes. */
  skipPaths?: string[];
}

/**
 * Builds request-logging middleware that records one access line per request;
 * paths listed in `skipPaths` are served but not logged.
 *
 * Successes are logged at `info`, client errors (4xx) at `warn`, and server
 * errors (5xx) at `error` — unless the global error handler already logged the
 * failure with its stack trace, in which case the request is not logged twice.
 *
 * @param logger - Logger to write access lines to.
 * @param options - Optional settings; `skipPaths` lists request paths to leave
 *   out of access logging (exact match), e.g. health probes.
 * @returns A Hono middleware.
 */
export function requestLoggingMiddleware(
  logger: Logger,
  options: RequestLoggingOptions = {}
): MiddlewareHandler<Env> {
  const skipPaths = new Set(options.skipPaths ?? []);
  return async (c, next) => {
    if (skipPaths.has(c.req.path)) {
      await next();
      return;
    }
    const startedAt = process.hrtime.bigint();
    await next();
    if (c.get('errorLogged')) {
      // The error handler already logged this failure with its stack trace.
      return;
    }
    const status = c.res.status;
    const details = {
      method: c.req.method,
      path: c.req.path,
      status,
      durationMs: Math.round((Number(process.hrtime.bigint() - startedAt) / 1e6) * 10) / 10,
    };
    if (status >= 500) {
      logger.error(details, 'request failed');
    } else if (status >= 400) {
      logger.warn(details, 'request rejected');
    } else {
      logger.info(details, 'request completed');
    }
  };
}

/**
 * Builds the global error handler: logs unhandled errors with their stack at
 * `error` level and returns a generic JSON response that leaks no internals.
 *
 * @param logger - Logger to write the failure to.
 * @returns A Hono error handler.
 */
export function createErrorHandler(logger: Logger): ErrorHandler<Env> {
  return (err, c) => {
    logger.error(
      { err, method: c.req.method, path: c.req.path, status: 500 },
      'unhandled request error'
    );
    c.set('errorLogged', true);
    return c.json({ error: 'Internal Server Error' }, 500);
  };
}

/**
 * Flushes any buffered log records (such as those queued for a pino-roll
 * worker thread), bounded by `timeoutMs` so shutdown cannot hang.
 */
export function flushLogger(log: Logger = logger, timeoutMs = 1000): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    timer.unref();
    log.flush(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Logging configuration resolved once from the environment at startup. */
export const loggerConfig: LoggerConfig = resolveLoggerConfig();

/** Process-wide logger used by the server, storage providers, and middleware. */
export const logger: Logger = createLogger({
  level: loggerConfig.level,
  dir: loggerConfig.dir,
  pretty: loggerConfig.pretty,
  retentionDays: loggerConfig.retentionDays,
});

/**
 * Unit tests for the logging module in `logger.ts`.
 *
 * Covers environment configuration resolution, sink selection (injected streams,
 * pretty formatting, daily-rotated files), the pretty formatter, request access
 * logging, and the global error handler. Run with `npm test`.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { Hono } from 'hono';

import type { Env } from '../types.js';
import {
  createErrorHandler,
  createLogger,
  flushLogger,
  formatPrettyLine,
  PrettyStream,
  requestLoggingMiddleware,
  resolveLoggerConfig,
} from './logger.js';

/** Writable stream that records everything written to it, one entry per write. */
class CollectingStream extends Writable {
  readonly writes: string[] = [];

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ): void {
    this.writes.push(chunk.toString());
    callback();
  }
}

/** Parses every JSON log line written to a collecting stream. */
function parsedRecords(stream: CollectingStream): Array<Record<string, unknown>> {
  return stream.writes
    .flatMap((write) => write.split('\n'))
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Polls a log directory until a non-empty .log file appears (pino-roll writes asynchronously). */
async function waitForLogContents(dir: string): Promise<string> {
  for (let attempt = 0; attempt < 80; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    for (const file of await readdir(dir)) {
      if (file.endsWith('.log')) {
        const contents = await readFile(join(dir, file), 'utf8');
        if (contents.length > 0) return contents;
      }
    }
  }
  return '';
}

/** Builds a logger writing to a fresh collecting stream for assertions. */
function testLogger(level = 'trace'): {
  log: ReturnType<typeof createLogger>;
  stream: CollectingStream;
} {
  const stream = new CollectingStream();
  return { log: createLogger({ level, stream }), stream };
}

describe('resolveLoggerConfig', () => {
  it('defaults to debug outside production and info in production', () => {
    assert.deepEqual(resolveLoggerConfig({}, false), {
      level: 'debug',
      dir: undefined,
      pretty: false,
      requests: true,
      retentionDays: 30,
    });
    assert.equal(resolveLoggerConfig({ NODE_ENV: 'production' }, false).level, 'info');
  });

  it('honors a valid LOG_LEVEL', () => {
    assert.equal(resolveLoggerConfig({ LOG_LEVEL: 'warn' }, false).level, 'warn');
  });

  it('falls back to the environment default for an invalid LOG_LEVEL', () => {
    assert.equal(
      resolveLoggerConfig({ LOG_LEVEL: 'banana', NODE_ENV: 'production' }, false).level,
      'info'
    );
  });

  it('trims LOG_DIR and treats blank values as unset', () => {
    assert.equal(resolveLoggerConfig({ LOG_DIR: '  ' }, false).dir, undefined);
    assert.equal(resolveLoggerConfig({ LOG_DIR: ' /var/log/zen ' }, false).dir, '/var/log/zen');
  });

  it('forces JSON output when a file sink is configured', () => {
    // A TTY alone or LOG_PRETTY=true must not enable pretty output once logs go to files.
    assert.equal(resolveLoggerConfig({ LOG_DIR: '/var/log/zen' }, true).pretty, false);
    assert.equal(
      resolveLoggerConfig({ LOG_DIR: '/var/log/zen', LOG_PRETTY: 'true' }, true).pretty,
      false
    );
  });

  it('auto-detects pretty output on a TTY outside production', () => {
    assert.equal(resolveLoggerConfig({}, true).pretty, true);
    assert.equal(resolveLoggerConfig({ NODE_ENV: 'production' }, true).pretty, false);
  });

  it('lets LOG_PRETTY override auto-detection', () => {
    assert.equal(resolveLoggerConfig({ LOG_PRETTY: 'true' }, false).pretty, true);
    assert.equal(resolveLoggerConfig({ LOG_PRETTY: 'false' }, true).pretty, false);
  });

  it('suppresses request logging only when LOG_REQUESTS is false', () => {
    assert.equal(resolveLoggerConfig({ LOG_REQUESTS: 'false' }, false).requests, false);
    assert.equal(resolveLoggerConfig({ LOG_REQUESTS: 'true' }, false).requests, true);
    assert.equal(resolveLoggerConfig({}, false).requests, true);
  });

  it('parses LOG_RETENTION_DAYS, defaulting to 30 and allowing 0 for unlimited', () => {
    assert.equal(resolveLoggerConfig({}, false).retentionDays, 30);
    assert.equal(resolveLoggerConfig({ LOG_RETENTION_DAYS: '7' }, false).retentionDays, 7);
    assert.equal(resolveLoggerConfig({ LOG_RETENTION_DAYS: ' 14 ' }, false).retentionDays, 14);
    assert.equal(resolveLoggerConfig({ LOG_RETENTION_DAYS: '0' }, false).retentionDays, 0);
    assert.equal(resolveLoggerConfig({ LOG_RETENTION_DAYS: 'abc' }, false).retentionDays, 30);
    assert.equal(resolveLoggerConfig({ LOG_RETENTION_DAYS: '-1' }, false).retentionDays, 30);
    assert.equal(resolveLoggerConfig({ LOG_RETENTION_DAYS: '30.5' }, false).retentionDays, 30);
  });
});

describe('createLogger', () => {
  it('writes JSON records to an injected stream', () => {
    const { log, stream } = testLogger('info');
    log.info({ method: 'GET' }, 'request completed');
    const [record] = parsedRecords(stream);
    assert.equal(record.msg, 'request completed');
    assert.equal(record.method, 'GET');
    assert.equal(record.level, 30);
  });

  it('filters records below the configured level', () => {
    const { log, stream } = testLogger('warn');
    log.info('suppressed');
    log.warn('kept');
    const records = parsedRecords(stream);
    assert.equal(records.length, 1);
    assert.equal(records[0].msg, 'kept');
  });

  it('defaults invalid levels to info', () => {
    assert.equal(createLogger({ level: 'nope', stream: new CollectingStream() }).level, 'info');
  });

  it('pretty-prints records when requested', () => {
    const stream = new CollectingStream();
    const log = createLogger({ level: 'info', stream, pretty: true });
    log.info({ runId: 'r1' }, 'run ingested');
    const text = stream.writes.join('');
    assert.ok(text.includes('INFO'));
    assert.ok(text.includes('run ingested'));
    assert.ok(text.includes('runId=r1'));
    assert.ok(!text.trimStart().startsWith('{'));
  });

  it('writes daily-rotated files when a directory is configured', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zen-server-log-'));
    const log = createLogger({ level: 'info', dir, retentionDays: 7 });
    try {
      log.info({ runId: 'r1' }, 'file sink works');
      await flushLogger(log);
      const contents = await waitForLogContents(dir);
      assert.match(contents, /file sink works/);
      assert.match(contents, /"runId":"r1"/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('writes without a retention limit when retention is disabled', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zen-server-log-'));
    const log = createLogger({ level: 'info', dir, retentionDays: 0 });
    try {
      log.info({ runId: 'r2' }, 'unlimited sink works');
      await flushLogger(log);
      const contents = await waitForLogContents(dir);
      assert.match(contents, /unlimited sink works/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('falls back to stdout without throwing when dir is occupied by a file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zen-server-log-'));
    const occupied = join(dir, 'occupied');
    await writeFile(occupied, 'x');
    try {
      const log = createLogger({ level: 'info', dir: occupied });
      assert.equal(log.level, 'info');
      await flushLogger(log);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('formatPrettyLine', () => {
  it('formats time, level, message, and extras while dropping pino internals', () => {
    const line = formatPrettyLine(
      JSON.stringify({
        level: 30,
        time: Date.now(),
        msg: 'hello',
        method: 'GET',
        pid: 42,
        hostname: 'box',
      })
    );
    assert.match(line, /^\d{2}:\d{2}:\d{2}\.\d{3} INFO\s+hello method=GET$/);
  });

  it('maps numeric levels to labels', () => {
    assert.match(formatPrettyLine(JSON.stringify({ level: 40, msg: 'm' })), /WARN/);
    assert.match(formatPrettyLine(JSON.stringify({ level: 50, msg: 'm' })), /ERROR/);
  });

  it('escapes control characters so values never break the line', () => {
    const line = formatPrettyLine(
      JSON.stringify({
        level: 30,
        msg: 'a\nb',
        note: 'x\ny',
        tab: 'p\tq',
        cr: 'r\rs',
        ctl: 'a\u0001b',
      })
    );
    assert.ok(!line.includes('\n'));
    assert.ok(!line.includes('\r'));
    assert.match(line, /a\\nb/);
    assert.match(line, /note=x\\ny/);
    assert.match(line, /tab=p\\tq/);
    assert.match(line, /cr=r\\rs/);
    assert.match(line, /ctl=a\\x01b/);
  });

  it('JSON-encodes object values and stringifies the rest', () => {
    const line = formatPrettyLine(
      JSON.stringify({ level: 30, msg: 'm', meta: { a: 1 }, count: 2 })
    );
    assert.match(line, /meta=\{"a":1\} count=2/);
  });

  it('passes through unparseable and non-object JSON lines unchanged', () => {
    assert.equal(formatPrettyLine('not json'), 'not json');
    assert.equal(formatPrettyLine('null'), 'null');
    assert.equal(formatPrettyLine('123'), '123');
    assert.equal(formatPrettyLine('["a"]'), '["a"]');
  });

  it('escapes control characters in keys and C1 control sequences', () => {
    const line = formatPrettyLine(JSON.stringify({ level: 30, msg: 'ok\u009b', ['k\n1']: 'v' }));
    assert.ok(!line.includes('\n'));
    assert.match(line, /ok\\x9b/);
    assert.match(line, /k\\n1=v/);
  });

  it('omits missing time and message gracefully', () => {
    assert.match(formatPrettyLine(JSON.stringify({ level: 30 })), /^INFO/);
  });
});

describe('pretty error rendering', () => {
  it('renders a serialized error as message plus indented stack frames', () => {
    const err = {
      type: 'Error',
      message: 'listen EADDRINUSE: address already in use :::3000',
      stack:
        'Error: listen EADDRINUSE: address already in use :::3000\n    at Server.listen (node:net:2624:7)\n    at bootstrap (src/server.ts:158:12)',
      code: 'EADDRINUSE',
    };
    const line = formatPrettyLine(
      JSON.stringify({ level: 50, msg: 'could not listen', err, port: 3000 })
    );
    const lines = line.split('\n');
    assert.equal(lines[0], 'ERROR could not listen port=3000');
    assert.equal(lines[1], 'Error: listen EADDRINUSE: address already in use :::3000');
    assert.equal(lines[2], '    at Server.listen (node:net:2624:7)');
    assert.equal(lines[3], '    at bootstrap (src/server.ts:158:12)');
    assert.equal(lines.length, 4);
    // The stack header is not repeated and nothing is JSON-escaped.
    assert.equal(line.split('Error: listen').length - 1, 1);
    assert.ok(!line.includes('\\n'));
    assert.ok(!line.includes('"stack"'));
  });

  it('renders an error without a stack as a single readable line', () => {
    const line = formatPrettyLine(
      JSON.stringify({ level: 50, msg: 'm', err: { type: 'Error', message: 'boom' } })
    );
    assert.equal(line, 'ERROR m\nError: boom');
  });

  it('escapes error messages and drops message-shaped stack lines so frames cannot be forged', () => {
    const line = formatPrettyLine(
      JSON.stringify({
        level: 50,
        msg: 'm',
        err: {
          type: 'Error',
          message: 'boom\nERROR forged line',
          stack: 'Error: boom\nERROR forged line\n    at x (y:1:1)',
        },
      })
    );
    assert.ok(!line.split('\n').includes('ERROR forged line'));
    assert.match(line, /Error: boom\\nERROR forged line/);
    assert.ok(line.includes('    at x (y:1:1)'));
  });

  it('falls back to the plain value formatter for non-object errors', () => {
    const line = formatPrettyLine(JSON.stringify({ level: 50, msg: 'm', err: 'boom' }));
    assert.equal(line, 'ERROR m\nboom');
  });

  it('passes multi-line error blocks through PrettyStream unchanged', async () => {
    const dest = new CollectingStream();
    const stream = new PrettyStream(dest);
    const record = JSON.stringify({
      level: 50,
      msg: 'm',
      err: { type: 'Error', message: 'boom', stack: 'Error: boom\n    at x (y:1:1)' },
    });
    stream.write(`${record}\n`);
    await new Promise<void>((resolve) => stream.end(resolve));
    assert.match(dest.writes.join(''), /ERROR m\nError: boom\n {4}at x \(y:1:1\)\n$/);
  });
});

describe('PrettyStream', () => {
  it('buffers partial lines across chunks and flushes on end', async () => {
    const dest = new CollectingStream();
    const stream = new PrettyStream(dest);
    const full = JSON.stringify({ level: 30, msg: 'split-line' });
    const mid = Math.floor(full.length / 2);
    stream.write(full.slice(0, mid));
    stream.write(full.slice(mid));
    await new Promise<void>((resolve) => stream.end(resolve));
    const text = dest.writes.join('');
    assert.match(text, /INFO\s+split-line/);
  });
});

/** Mounts the request middleware and error handler over representative routes. */
function createTestApp(log: ReturnType<typeof createLogger>): Hono<Env> {
  const app = new Hono<Env>();
  app.use('*', requestLoggingMiddleware(log));
  app.get('/ok', (c) => c.json({ ok: true }, 201));
  app.get('/bad', (c) => c.json({ error: 'nope' }, 400));
  app.get('/returned-500', (c) => c.json({ error: 'server' }, 500));
  app.get('/boom', () => {
    throw new Error('boom');
  });
  app.onError(createErrorHandler(log));
  return app;
}

describe('requestLoggingMiddleware', () => {
  it('logs successful requests at info with timing details', async () => {
    const { log, stream } = testLogger();
    const res = await createTestApp(log).fetch(new Request('http://localhost/ok'));
    assert.equal(res.status, 201);
    const [record] = parsedRecords(stream);
    assert.equal(record.msg, 'request completed');
    assert.equal(record.level, 30);
    assert.equal(record.method, 'GET');
    assert.equal(record.path, '/ok');
    assert.equal(record.status, 201);
    assert.equal(typeof record.durationMs, 'number');
  });

  it('logs client errors at warn', async () => {
    const { log, stream } = testLogger();
    const res = await createTestApp(log).fetch(new Request('http://localhost/bad'));
    assert.equal(res.status, 400);
    const [record] = parsedRecords(stream);
    assert.equal(record.msg, 'request rejected');
    assert.equal(record.level, 40);
    assert.equal(record.status, 400);
  });

  it('logs returned server errors at error exactly once', async () => {
    const { log, stream } = testLogger();
    const res = await createTestApp(log).fetch(new Request('http://localhost/returned-500'));
    assert.equal(res.status, 500);
    const records = parsedRecords(stream);
    assert.equal(records.length, 1);
    assert.equal(records[0].msg, 'request failed');
    assert.equal(records[0].level, 50);
    assert.equal(records[0].status, 500);
  });

  it('logs unhandled errors once with the stack and hides internals', async () => {
    const { log, stream } = testLogger();
    const res = await createTestApp(log).fetch(new Request('http://localhost/boom'));
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: 'Internal Server Error' });
    const records = parsedRecords(stream);
    // The error handler logs the failure; the middleware must not duplicate it.
    assert.equal(records.length, 1);
    assert.equal(records[0].msg, 'unhandled request error');
    assert.equal(records[0].level, 50);
    assert.equal(records[0].method, 'GET');
    assert.equal(records[0].path, '/boom');
    const err = records[0].err as { message: string; stack: string };
    assert.equal(err.message, 'boom');
    assert.ok(err.stack.includes('Error'));
  });

  it('skips access logging for paths listed in skipPaths', async () => {
    const { log, stream } = testLogger();
    const app = new Hono<Env>();
    app.use('*', requestLoggingMiddleware(log, { skipPaths: ['/health'] }));
    app.get('/health', (c) => c.json({ status: 'ok' }));
    app.get('/ok', (c) => c.json({ ok: true }, 201));
    const healthRes = await app.fetch(new Request('http://localhost/health'));
    const okRes = await app.fetch(new Request('http://localhost/ok'));
    assert.equal(healthRes.status, 200);
    assert.equal(okRes.status, 201);
    const records = parsedRecords(stream);
    assert.equal(records.length, 1);
    assert.equal(records[0].path, '/ok');
  });
});

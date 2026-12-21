/**
 * Unit tests for the shared, user-facing startup and configuration messages.
 * Run with `npm test`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DATABASE_URL_REQUIRED, listenFailureHint } from './configMessages.js';

describe('configMessages', () => {
  it('documents the missing DATABASE_URL remedy', () => {
    assert.ok(DATABASE_URL_REQUIRED.includes('DATABASE_URL is not set'));
  });

  it('names the busy port and suggests a free one for EADDRINUSE', () => {
    const hint = listenFailureHint('EADDRINUSE', 3000);
    assert.ok(hint?.includes('Port 3000 is already in use'));
    assert.ok(hint?.includes('PORT=3001'));
  });

  it('does not suggest an out-of-range port at the top of the range', () => {
    const hint = listenFailureHint('EADDRINUSE', 65535);
    assert.ok(hint?.includes('Port 65535 is already in use'));
    assert.ok(!hint?.includes('65536'));
  });

  it('explains the privilege requirement for EACCES', () => {
    const hint = listenFailureHint('EACCES', 80);
    assert.ok(hint?.includes('port 80'));
    assert.ok(hint?.includes('elevated privileges'));
  });

  it('returns undefined for codes without a standard remedy', () => {
    assert.equal(listenFailureHint(undefined, 3000), undefined);
    assert.equal(listenFailureHint('EPERM', 3000), undefined);
  });
});

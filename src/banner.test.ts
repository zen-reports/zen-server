import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatStartupBanner, SERVER_VERSION } from './banner.js';

describe('banner', () => {
  it('exposes the package version as a non-empty string', () => {
    assert.equal(typeof SERVER_VERSION, 'string');
    assert.ok(SERVER_VERSION.length > 0);
  });

  it('formats the ASCII logo and runtime metadata', () => {
    const output = formatStartupBanner({
      version: '1.2.3',
      port: 4000,
      storageProvider: 's3',
      env: 'development',
    });

    assert.ok(output.includes('_____'));
    assert.ok(output.includes('v1.2.3'));
    assert.ok(output.includes('Port: 4000'));
    assert.ok(output.includes('Storage: s3'));
    assert.ok(output.includes('Mode: development'));
    assert.ok(output.endsWith('\n'));
  });
});

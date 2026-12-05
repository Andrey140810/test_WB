import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { maskSecret } from '../src/logger.ts';

describe('maskSecret', () => {
  it('keeps only a short prefix of a JWT', () => {
    const masked = maskSecret('eyJhbGciOiJIUzI1NiJ9.payload.signature');
    assert.equal(masked, 'eyJh…***');
  });

  it('hides short secrets completely', () => {
    assert.equal(maskSecret('abc'), '***');
  });
});

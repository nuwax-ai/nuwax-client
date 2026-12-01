/**
 * 单元测试: logRedact
 *
 * 日志脱敏已停用：日志只落在用户自己的机器上，打码会掩盖排障信息。
 * 这里断言两个入口都原样返回，防止后续改动悄悄把脱敏加回来。
 */

import { describe, it, expect } from 'vitest';
import { redactForLog, redactStringForLog } from './logRedact';

describe('logRedact (redaction disabled)', () => {
  describe('redactForLog', () => {
    it('returns sensitive fields verbatim', () => {
      const input = {
        api_key: 'ak-1234567890abcdef',
        apiKey: 'sk-abcdefghijklmnop',
        token: 'my-secret-token-12345',
        password: 'supersecretpassword',
        nested: { access_key: 'sak-zzzzzzzzzzzzzzzz' },
      };
      expect(redactForLog(input)).toEqual(input);
    });

    it('leaves short values alone', () => {
      expect(redactForLog({ api_key: 'short' })).toEqual({ api_key: 'short' });
    });

    it('passes arrays and primitives through', () => {
      expect(redactForLog([{ token: 't' }, 'plain', 42, null])).toEqual([
        { token: 't' },
        'plain',
        42,
        null,
      ]);
    });
  });

  describe('redactStringForLog', () => {
    it('returns the input unchanged', () => {
      const input =
        '{"api_key":"ak-1234567890abcdef","url":"https://x.test/?ak=zzz&ts=111"} Authorization: Bearer abcdefghijklmnop';
      expect(redactStringForLog(input)).toBe(input);
    });

    it('stringifies non-string input', () => {
      expect(redactStringForLog(42 as unknown as string)).toBe('42');
    });
  });
});

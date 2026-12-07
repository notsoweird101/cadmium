import { describe, expect, it } from 'vitest';
import { inboxCursor, inboxIds, isNotificationId } from '../../src/lib/notifications';

describe('notification API bounds', () => {
  it('accepts only canonical positive safe-integer cursors or the first page', () => {
    expect(inboxCursor(null)).toBeNull();
    expect(inboxCursor('1')).toBe(1);
    expect(inboxCursor('9007199254740991')).toBe(Number.MAX_SAFE_INTEGER);
    for (const invalid of ['0', ' 2', '-1', '2.0', '01', '1e3', 'Infinity', '9007199254740992', '', '2,3']) {
      expect(inboxCursor(invalid)).toBeUndefined();
    }
  });
  it('bounds and deduplicates explicit per-page read receipts', () => {
    expect(inboxIds([2, 1, 2])).toEqual([2, 1]);
    expect(inboxIds(Array.from({ length: 30 }, (_, i) => i + 1))).toHaveLength(30);
    for (const invalid of [null, [], [0], ['1'], [NaN], [1.2], [Number.MAX_SAFE_INTEGER + 1], Array(31).fill(1)]) {
      expect(inboxIds(invalid)).toBeNull();
    }
    expect(isNotificationId(Number.MAX_SAFE_INTEGER)).toBe(true);
  });
});

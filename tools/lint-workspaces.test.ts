import { describe, expect, test } from 'bun:test';
import { resolveConcurrency, runWithConcurrency } from './lint-workspaces.js';

describe('resolveConcurrency', () => {
  test('caps default concurrency at 4 and available parallelism', () => {
    expect(resolveConcurrency(undefined, 13, 8)).toBe(4);
    expect(resolveConcurrency(undefined, 13, 2)).toBe(2);
    expect(resolveConcurrency(undefined, 2, 8)).toBe(2);
    expect(resolveConcurrency(undefined, 0, 8)).toBe(1);
  });

  test('honors valid CANOPY_LINT_CONCURRENCY override clamped to group count', () => {
    expect(resolveConcurrency('3', 13, 8)).toBe(3);
    expect(resolveConcurrency('20', 13, 8)).toBe(13);
    expect(resolveConcurrency(' 2 ', 13, 8)).toBe(2);
  });

  test('falls back to default for invalid or non-positive overrides', () => {
    expect(resolveConcurrency('0', 13, 8)).toBe(4);
    expect(resolveConcurrency('-2', 13, 8)).toBe(4);
    expect(resolveConcurrency('abc', 13, 8)).toBe(4);
  });
});

describe('runWithConcurrency', () => {
  test('returns empty array for empty input', async () => {
    const results = await runWithConcurrency([], 4, async (item: number) => item * 2);
    expect(results).toEqual([]);
  });

  test('preserves input order even when slower items finish later', async () => {
    const delays = [40, 5, 25, 1, 15];
    const results = await runWithConcurrency(delays, 3, async (delayMs) => {
      await Bun.sleep(delayMs);
      return `done:${delayMs}`;
    });
    expect(results).toEqual(['done:40', 'done:5', 'done:25', 'done:1', 'done:15']);
  });

  test('never exceeds configured concurrency bound', async () => {
    let active = 0;
    let maxActive = 0;
    const items = [1, 2, 3, 4, 5, 6, 7, 8];

    const results = await runWithConcurrency(items, 3, async (item) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Bun.sleep(10);
      active -= 1;
      return item * 10;
    });

    expect(maxActive).toBeLessThanOrEqual(3);
    expect(maxActive).toBe(3);
    expect(results).toEqual([10, 20, 30, 40, 50, 60, 70, 80]);
  });
});

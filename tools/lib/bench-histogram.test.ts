import { describe, expect, test } from 'bun:test';
import {
  createDistributionSnapshot,
  createHdrHistogram,
  exportSnapshotJson,
  getPercentile,
  getPercentiles,
  recordSample,
  recordSamples,
  sampleAsync,
  sampleSync,
  summarizeSamples,
} from './bench-histogram';

describe('createHdrHistogram', () => {
  test('creates an empty histogram with default configuration', () => {
    const result = createHdrHistogram();
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.totalCount).toBe(0);
    expect(result.value.config.lowestDiscernibleValue).toBe(0.001);
    expect(result.value.config.highestTrackableValue).toBe(3_600_000);
    expect(result.value.config.significantFigures).toBe(3);
    expect(result.value.config.unit).toBe('ms');
  });

  test('rejects invalid configurations', () => {
    expect(createHdrHistogram({ lowestDiscernibleValue: 0 }).ok).toBe(false);
    expect(createHdrHistogram({ lowestDiscernibleValue: -1 }).ok).toBe(false);
    expect(createHdrHistogram({ lowestDiscernibleValue: NaN }).ok).toBe(false);
    expect(createHdrHistogram({ lowestDiscernibleValue: 10, highestTrackableValue: 15 }).ok).toBe(
      false,
    );
    expect(createHdrHistogram({ unit: ' '.repeat(3) }).ok).toBe(false);
    // @ts-expect-error testing runtime validation of invalid significantFigures
    expect(createHdrHistogram({ significantFigures: 6 }).ok).toBe(false);
  });
});

describe('recordSample and recordSamples', () => {
  test('records samples immutably without mutating prior histogram state', () => {
    const baseResult = createHdrHistogram();
    expect(baseResult.ok).toBe(true);
    if (!baseResult.ok) return;

    const first = recordSample(baseResult.value, 5);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = recordSamples(first.value, [10, 15]);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(baseResult.value.totalCount).toBe(0);
    expect(first.value.totalCount).toBe(1);
    expect(second.value.totalCount).toBe(3);
    expect(second.value.min).toBe(5);
    expect(second.value.max).toBe(15);
    expect(second.value.sum).toBe(30);
  });

  test('returns unchanged histogram when recording empty sample array', () => {
    const baseResult = createHdrHistogram();
    expect(baseResult.ok).toBe(true);
    if (!baseResult.ok) return;

    const updated = recordSamples(baseResult.value, []);
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;

    expect(updated.value.totalCount).toBe(0);
  });

  test('records zero and sub-resolution values in the lowest bucket', () => {
    const baseResult = createHdrHistogram({
      lowestDiscernibleValue: 0.001,
      highestTrackableValue: 1000,
    });
    expect(baseResult.ok).toBe(true);
    if (!baseResult.ok) return;

    const updated = recordSamples(baseResult.value, [0, 0.0001, 0.001]);
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;

    expect(updated.value.totalCount).toBe(3);
    expect(updated.value.min).toBe(0);
    expect(updated.value.max).toBe(0.001);
  });

  test('rejects negative, non-finite, and out-of-range samples', () => {
    const baseResult = createHdrHistogram({
      lowestDiscernibleValue: 1,
      highestTrackableValue: 100,
    });
    expect(baseResult.ok).toBe(true);
    if (!baseResult.ok) return;

    const neg = recordSample(baseResult.value, -0.1);
    expect(neg.ok).toBe(false);
    if (!neg.ok) expect(neg.error.code).toBe('INVALID_SAMPLE');

    const nan = recordSample(baseResult.value, NaN);
    expect(nan.ok).toBe(false);
    if (!nan.ok) expect(nan.error.code).toBe('INVALID_SAMPLE');

    const inf = recordSample(baseResult.value, Infinity);
    expect(inf.ok).toBe(false);
    if (!inf.ok) expect(inf.error.code).toBe('INVALID_SAMPLE');

    const tooBig = recordSample(baseResult.value, 100.01);
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) expect(tooBig.error.code).toBe('OUT_OF_RANGE');
  });
});

describe('percentile calculations', () => {
  test('returns EMPTY_HISTOGRAM when computing percentiles on an empty histogram', () => {
    const baseResult = createHdrHistogram();
    expect(baseResult.ok).toBe(true);
    if (!baseResult.ok) return;

    const single = getPercentile(baseResult.value, 50);
    expect(single.ok).toBe(false);
    if (!single.ok) expect(single.error.code).toBe('EMPTY_HISTOGRAM');

    const summary = getPercentiles(baseResult.value);
    expect(summary.ok).toBe(false);
    if (!summary.ok) expect(summary.error.code).toBe('EMPTY_HISTOGRAM');
  });

  test('rejects invalid percentile arguments', () => {
    const baseResult = createHdrHistogram();
    expect(baseResult.ok).toBe(true);
    if (!baseResult.ok) return;

    const populated = recordSample(baseResult.value, 10);
    expect(populated.ok).toBe(true);
    if (!populated.ok) return;

    expect(getPercentile(populated.value, -1).ok).toBe(false);
    expect(getPercentile(populated.value, 100.1).ok).toBe(false);
    expect(getPercentile(populated.value, NaN).ok).toBe(false);
  });

  test('calculates exact percentiles for single-value and uniform-value histograms', () => {
    const snapshot = summarizeSamples('constant', [12.34, 12.34, 12.34, 12.34]);
    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) return;

    expect(snapshot.value.count).toBe(4);
    expect(snapshot.value.min).toBe(12.34);
    expect(snapshot.value.max).toBe(12.34);
    expect(snapshot.value.mean).toBeCloseTo(12.34, 10);
    expect(snapshot.value.stdDev).toBe(0);
    expect(snapshot.value.percentiles).toEqual({
      p50: 12.34,
      p75: 12.34,
      p90: 12.34,
      p99: 12.34,
      p99_9: 12.34,
    });
  });

  test('calculates accurate p50, p75, p90, p99, p99.9 across 1..1000 within 0.1% HDR precision', () => {
    const samples = Array.from({ length: 1000 }, (_, index) => index + 1);
    const snapshot = summarizeSamples('uniform-1000', samples, {
      lowestDiscernibleValue: 0.001,
      highestTrackableValue: 10_000,
      significantFigures: 3,
    });
    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) return;

    const { percentiles, min, max, mean, count } = snapshot.value;
    expect(count).toBe(1000);
    expect(min).toBe(1);
    expect(max).toBe(1000);
    expect(mean).toBeCloseTo(500.5, 6);

    const expectWithinRelativeTolerance = (actual: number, expected: number): void => {
      const relativeError = Math.abs(actual - expected) / expected;
      expect(relativeError).toBeLessThanOrEqual(0.002);
    };

    expectWithinRelativeTolerance(percentiles.p50, 500);
    expectWithinRelativeTolerance(percentiles.p75, 750);
    expectWithinRelativeTolerance(percentiles.p90, 900);
    expectWithinRelativeTolerance(percentiles.p99, 990);
    expectWithinRelativeTolerance(percentiles.p99_9, 999);
    expect(min).toBeLessThanOrEqual(percentiles.p50);
    expect(percentiles.p50).toBeLessThanOrEqual(percentiles.p75);
    expect(percentiles.p75).toBeLessThanOrEqual(percentiles.p90);
    expect(percentiles.p90).toBeLessThanOrEqual(percentiles.p99);
    expect(percentiles.p99).toBeLessThanOrEqual(percentiles.p99_9);
    expect(percentiles.p99_9).toBeLessThanOrEqual(max);
  });

  test('captures tail outliers accurately in p99.9 across high dynamic range', () => {
    const fast = Array.from({ length: 995 }, () => 0.25);
    const medium = Array.from({ length: 4 }, () => 15);
    const tail = [500];
    const snapshot = summarizeSamples('heavy-tail', [...fast, ...medium, ...tail], {
      lowestDiscernibleValue: 0.001,
      highestTrackableValue: 10_000,
      significantFigures: 3,
    });
    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) return;

    expect(snapshot.value.percentiles.p50).toBeCloseTo(0.25, 3);
    expect(snapshot.value.percentiles.p90).toBeCloseTo(0.25, 3);
    expect(snapshot.value.percentiles.p99).toBeCloseTo(0.25, 3);
    expect(snapshot.value.percentiles.p99_9).toBeGreaterThanOrEqual(499);
    expect(snapshot.value.percentiles.p99_9).toBeLessThanOrEqual(500);
  });

  test('computes boundary percentiles 0 and 100', () => {
    const baseResult = createHdrHistogram();
    expect(baseResult.ok).toBe(true);
    if (!baseResult.ok) return;

    const populated = recordSamples(baseResult.value, [2, 4, 8, 16]);
    expect(populated.ok).toBe(true);
    if (!populated.ok) return;

    const p0 = getPercentile(populated.value, 0);
    const p100 = getPercentile(populated.value, 100);
    expect(p0.ok).toBe(true);
    expect(p100.ok).toBe(true);
    if (!(p0.ok && p100.ok)) {
      return;
    }

    expect(p0.value).toBe(2);
    expect(p100.value).toBe(16);
  });
});

describe('JSON distribution snapshot export', () => {
  test('returns EMPTY_HISTOGRAM when exporting an empty histogram', () => {
    const baseResult = createHdrHistogram();
    expect(baseResult.ok).toBe(true);
    if (!baseResult.ok) return;

    const snapshot = createDistributionSnapshot('empty', baseResult.value);
    expect(snapshot.ok).toBe(false);
    if (!snapshot.ok) expect(snapshot.error.code).toBe('EMPTY_HISTOGRAM');
  });

  test('exports a structured JSON distribution snapshot with consistent bucket counts', () => {
    const snapshotResult = summarizeSamples(
      'graph-apply-event',
      [1, 2, 2, 3, 10, 50],
      { unit: 'ms', significantFigures: 3 },
      '2026-12-06T00:00:00.000Z',
    );
    expect(snapshotResult.ok).toBe(true);
    if (!snapshotResult.ok) return;

    const snapshot = snapshotResult.value;
    expect(snapshot.schemaVersion).toBe(1);
    expect(snapshot.name).toBe('graph-apply-event');
    expect(snapshot.unit).toBe('ms');
    expect(snapshot.recordedAt).toBe('2026-12-06T00:00:00.000Z');
    expect(snapshot.count).toBe(6);

    const bucketSum = snapshot.histogram.buckets.reduce((sum, bucket) => sum + bucket.count, 0);
    expect(bucketSum).toBe(6);
    expect(
      snapshot.histogram.buckets.every((bucket) => bucket.lowerBound <= bucket.upperBound),
    ).toBe(true);

    const compactJson = exportSnapshotJson(snapshot, false);
    const parsed: unknown = JSON.parse(compactJson);
    expect(parsed).toEqual(snapshot);

    const prettyJson = exportSnapshotJson(snapshot, true);
    expect(prettyJson).toContain('\n');
    expect(JSON.parse(prettyJson)).toEqual(snapshot);
  });
});

describe('sampleSync and sampleAsync', () => {
  test('measures synchronous operations after warmup iterations', () => {
    let calls = 0;
    const result = sampleSync(
      'sync-op',
      () => {
        calls += 1;
        return calls;
      },
      { iterations: 10, warmupIterations: 3, recordedAt: '2026-12-06T00:00:00.000Z' },
    );

    expect(calls).toBe(13);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.name).toBe('sync-op');
    expect(result.value.count).toBe(10);
    expect(result.value.min).toBeGreaterThanOrEqual(0);
    expect(result.value.percentiles.p50).toBeLessThanOrEqual(result.value.percentiles.p99_9);
  });

  test('measures asynchronous operations sequentially after warmup iterations', async () => {
    let calls = 0;
    const result = await sampleAsync(
      'async-op',
      async () => {
        calls += 1;
        await Promise.resolve();
      },
      { iterations: 5, warmupIterations: 2 },
    );

    expect(calls).toBe(7);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.name).toBe('async-op');
    expect(result.value.count).toBe(5);
  });

  test('rejects invalid iteration counts', async () => {
    const syncInvalid = sampleSync('bad', () => 1, { iterations: 0 });
    expect(syncInvalid.ok).toBe(false);
    if (!syncInvalid.ok) expect(syncInvalid.error.code).toBe('INVALID_CONFIG');

    const asyncInvalid = await sampleAsync('bad', async () => 1, {
      iterations: 5,
      warmupIterations: -1,
    });
    expect(asyncInvalid.ok).toBe(false);
    if (!asyncInvalid.ok) expect(asyncInvalid.error.code).toBe('INVALID_CONFIG');
  });
});

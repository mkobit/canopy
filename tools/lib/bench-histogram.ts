export type Result<T, E> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: E }>;

export type HistogramErrorCode =
  'INVALID_CONFIG' | 'INVALID_SAMPLE' | 'OUT_OF_RANGE' | 'INVALID_PERCENTILE' | 'EMPTY_HISTOGRAM';

export type HistogramError = Readonly<{
  code: HistogramErrorCode;
  message: string;
}>;

export type SignificantFigures = 1 | 2 | 3 | 4 | 5;

export type HdrHistogramConfig = Readonly<{
  lowestDiscernibleValue: number;
  highestTrackableValue: number;
  significantFigures: SignificantFigures;
  unit: string;
}>;

export type HdrHistogramOptions = Readonly<Partial<HdrHistogramConfig>>;

export type HdrHistogram = Readonly<{
  config: HdrHistogramConfig;
  subBucketCount: number;
  subBucketHalfCount: number;
  subBucketHalfCountMagnitude: number;
  counts: ReadonlyMap<number, number>;
  totalCount: number;
  min: number;
  max: number;
  sum: number;
  m2: number;
}>;

export type PercentileSummary = Readonly<{
  p50: number;
  p75: number;
  p90: number;
  p99: number;
  p99_9: number;
}>;

export type HistogramBucketSnapshot = Readonly<{
  lowerBound: number;
  upperBound: number;
  count: number;
}>;

export type DistributionSnapshot = Readonly<{
  schemaVersion: 1;
  name: string;
  unit: string;
  recordedAt: string;
  count: number;
  min: number;
  max: number;
  mean: number;
  stdDev: number;
  percentiles: PercentileSummary;
  histogram: Readonly<{
    lowestDiscernibleValue: number;
    highestTrackableValue: number;
    significantFigures: SignificantFigures;
    buckets: readonly HistogramBucketSnapshot[];
  }>;
}>;

export type SamplingOptions = Readonly<{
  iterations: number;
  warmupIterations?: number;
  histogramOptions?: HdrHistogramOptions;
  recordedAt?: string;
}>;

const DEFAULT_CONFIG: HdrHistogramConfig = {
  lowestDiscernibleValue: 0.001,
  highestTrackableValue: 3_600_000,
  significantFigures: 3,
  unit: 'ms',
};

const VALID_SIGNIFICANT_FIGURES = new Set<number>([1, 2, 3, 4, 5]);

function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

function fail<E>(error: E): Result<never, E> {
  return { ok: false, error };
}

function isValidSignificantFigures(value: number): value is SignificantFigures {
  return VALID_SIGNIFICANT_FIGURES.has(value);
}

function validateConfig(config: HdrHistogramConfig): Result<HdrHistogramConfig, HistogramError> {
  if (!Number.isFinite(config.lowestDiscernibleValue) || config.lowestDiscernibleValue <= 0) {
    return fail({
      code: 'INVALID_CONFIG',
      message: `lowestDiscernibleValue must be a finite positive number, got ${config.lowestDiscernibleValue}`,
    });
  }
  if (
    !Number.isFinite(config.highestTrackableValue) ||
    config.highestTrackableValue < config.lowestDiscernibleValue * 2
  ) {
    return fail({
      code: 'INVALID_CONFIG',
      message: `highestTrackableValue must be finite and >= 2 * lowestDiscernibleValue, got ${config.highestTrackableValue}`,
    });
  }
  if (!isValidSignificantFigures(config.significantFigures)) {
    return fail({
      code: 'INVALID_CONFIG',
      message: `significantFigures must be an integer in [1, 5], got ${String(config.significantFigures)}`,
    });
  }
  if (config.unit.trim().length === 0) {
    return fail({
      code: 'INVALID_CONFIG',
      message: 'unit must be a non-empty string',
    });
  }
  return ok(config);
}

/**
Creates an empty immutable HDR histogram with the given precision and range configuration.
*/
export function createHdrHistogram(
  options: HdrHistogramOptions = {},
): Result<HdrHistogram, HistogramError> {
  const merged: HdrHistogramConfig = {
    lowestDiscernibleValue: options.lowestDiscernibleValue ?? DEFAULT_CONFIG.lowestDiscernibleValue,
    highestTrackableValue: options.highestTrackableValue ?? DEFAULT_CONFIG.highestTrackableValue,
    significantFigures: options.significantFigures ?? DEFAULT_CONFIG.significantFigures,
    unit: options.unit ?? DEFAULT_CONFIG.unit,
  };
  const validated = validateConfig(merged);
  if (!validated.ok) {
    return validated;
  }

  const largestValueWithSingleUnitResolution = 2 * 10 ** validated.value.significantFigures;
  const subBucketCountMagnitude = Math.ceil(Math.log2(largestValueWithSingleUnitResolution));
  const subBucketHalfCountMagnitude = Math.max(0, subBucketCountMagnitude - 1);
  const subBucketCount = 2 ** subBucketCountMagnitude;
  const subBucketHalfCount = subBucketCount / 2;

  return ok({
    config: validated.value,
    subBucketCount,
    subBucketHalfCount,
    subBucketHalfCountMagnitude,
    counts: new Map<number, number>(),
    totalCount: 0,
    min: Infinity,
    max: -Infinity,
    sum: 0,
    m2: 0,
  });
}

function valueToCountsIndex(histogram: HdrHistogram, value: number): number {
  const ticks = Math.round(value / histogram.config.lowestDiscernibleValue);
  if (ticks < histogram.subBucketCount) {
    return Math.max(0, ticks);
  }
  const msb = Math.floor(Math.log2(ticks));
  const bucketIndex = msb - histogram.subBucketHalfCountMagnitude;
  const subBucketIndex = Math.floor(ticks / 2 ** bucketIndex);
  return bucketIndex * histogram.subBucketHalfCount + subBucketIndex;
}

function countsIndexToBounds(
  histogram: HdrHistogram,
  countsIndex: number,
): Readonly<{ lowerBound: number; upperBound: number }> {
  const bucketIndex =
    countsIndex < histogram.subBucketCount
      ? 0
      : Math.floor(countsIndex / histogram.subBucketHalfCount) - 1;
  const subBucketIndex =
    countsIndex < histogram.subBucketCount
      ? countsIndex
      : (countsIndex % histogram.subBucketHalfCount) + histogram.subBucketHalfCount;

  const stepTicks = 2 ** bucketIndex;
  const lowTicks = subBucketIndex * stepTicks;
  const highTicks = lowTicks + stepTicks - 1;
  const resolution = histogram.config.lowestDiscernibleValue;

  return {
    lowerBound: lowTicks * resolution,
    upperBound: highTicks * resolution,
  };
}

function validateSample(histogram: HdrHistogram, value: number): Result<number, HistogramError> {
  if (!Number.isFinite(value) || value < 0) {
    return fail({
      code: 'INVALID_SAMPLE',
      message: `Sample value must be a finite non-negative number, got ${value}`,
    });
  }
  if (value > histogram.config.highestTrackableValue) {
    return fail({
      code: 'OUT_OF_RANGE',
      message: `Sample value ${value} exceeds highestTrackableValue ${histogram.config.highestTrackableValue}`,
    });
  }
  return ok(value);
}

type StatsSummary = Readonly<{
  totalCount: number;
  min: number;
  max: number;
  sum: number;
  m2: number;
}>;

function mergeStats(left: StatsSummary, right: StatsSummary): StatsSummary {
  if (left.totalCount === 0) {
    return right;
  }
  if (right.totalCount === 0) {
    return left;
  }
  const totalCount = left.totalCount + right.totalCount;
  const meanLeft = left.sum / left.totalCount;
  const meanRight = right.sum / right.totalCount;
  const delta = meanRight - meanLeft;
  const m2 =
    left.m2 + right.m2 + (delta * delta * (left.totalCount * right.totalCount)) / totalCount;

  return {
    totalCount,
    min: Math.min(left.min, right.min),
    max: Math.max(left.max, right.max),
    sum: left.sum + right.sum,
    m2,
  };
}

function summarizeSampleRange(
  samples: readonly number[],
  start: number,
  end: number,
): StatsSummary {
  if (end <= start) {
    return { totalCount: 0, min: Infinity, max: -Infinity, sum: 0, m2: 0 };
  }
  if (end - start === 1) {
    const value = samples[start] ?? 0;
    return { totalCount: 1, min: value, max: value, sum: value, m2: 0 };
  }
  const mid = Math.floor((start + end) / 2);
  return mergeStats(
    summarizeSampleRange(samples, start, mid),
    summarizeSampleRange(samples, mid, end),
  );
}

/**
Records a batch of latency samples into an immutable HDR histogram.
*/
export function recordSamples(
  histogram: HdrHistogram,
  samples: readonly number[],
): Result<HdrHistogram, HistogramError> {
  const firstInvalid = samples
    .map((sample) => validateSample(histogram, sample))
    .find((result): result is Readonly<{ ok: false; error: HistogramError }> => !result.ok);

  if (firstInvalid !== undefined) {
    return firstInvalid;
  }
  if (samples.length === 0) {
    return ok(histogram);
  }

  const indices = samples.map((sample) => valueToCountsIndex(histogram, sample));
  const grouped = Map.groupBy(indices, (index) => index);

  const updatedExisting: readonly (readonly [number, number])[] = [...histogram.counts].map(
    ([index, count]) => [index, count + (grouped.get(index)?.length ?? 0)] as const,
  );

  const addedNew: readonly (readonly [number, number])[] = [...grouped]
    .filter(([index]) => !histogram.counts.has(index))
    .map(([index, bucket]) => [index, bucket.length] as const);

  const batchStats = summarizeSampleRange(samples, 0, samples.length);
  const combinedStats = mergeStats(
    {
      totalCount: histogram.totalCount,
      min: histogram.min,
      max: histogram.max,
      sum: histogram.sum,
      m2: histogram.m2,
    },
    batchStats,
  );

  return ok({
    ...histogram,
    counts: new Map([...updatedExisting, ...addedNew]),
    totalCount: combinedStats.totalCount,
    min: combinedStats.min,
    max: combinedStats.max,
    sum: combinedStats.sum,
    m2: combinedStats.m2,
  });
}

/**
Records a single latency sample into an immutable HDR histogram.
*/
export function recordSample(
  histogram: HdrHistogram,
  value: number,
): Result<HdrHistogram, HistogramError> {
  return recordSamples(histogram, [value]);
}

function clampToObservedRange(histogram: HdrHistogram, value: number): number {
  return Math.min(histogram.max, Math.max(histogram.min, value));
}

type RankSearchResult = Readonly<{
  totalCount: number;
  foundIndex: number | undefined;
}>;

function findBucketAtRank(
  sortedEntries: readonly (readonly [number, number])[],
  start: number,
  end: number,
  targetRank: number,
): RankSearchResult {
  if (end <= start) {
    return { totalCount: 0, foundIndex: undefined };
  }
  if (end - start === 1) {
    const entry = sortedEntries[start];
    if (entry === undefined) {
      return { totalCount: 0, foundIndex: undefined };
    }
    const [countsIndex, count] = entry;
    return {
      totalCount: count,
      foundIndex: count >= targetRank ? countsIndex : undefined,
    };
  }
  const mid = Math.floor((start + end) / 2);
  const left = findBucketAtRank(sortedEntries, start, mid, targetRank);
  if (left.foundIndex !== undefined) {
    return left;
  }
  const right = findBucketAtRank(sortedEntries, mid, end, targetRank - left.totalCount);
  return {
    totalCount: left.totalCount + right.totalCount,
    foundIndex: right.foundIndex,
  };
}

function computePercentileFromSortedBuckets(
  histogram: HdrHistogram,
  sortedEntries: readonly (readonly [number, number])[],
  percentile: number,
): number {
  const targetRank = Math.max(1, Math.ceil((percentile / 100) * histogram.totalCount));
  const match = findBucketAtRank(sortedEntries, 0, sortedEntries.length, targetRank);
  const resolvedIndex = match.foundIndex ?? sortedEntries.at(-1)?.[0] ?? 0;
  const bounds = countsIndexToBounds(histogram, resolvedIndex);
  return clampToObservedRange(histogram, bounds.lowerBound);
}

/**
Calculates the value at a given percentile in `[0, 100]` from an HDR histogram.
*/
export function getPercentile(
  histogram: HdrHistogram,
  percentile: number,
): Result<number, HistogramError> {
  if (histogram.totalCount === 0) {
    return fail({
      code: 'EMPTY_HISTOGRAM',
      message: 'Cannot compute percentile of an empty histogram',
    });
  }
  if (!Number.isFinite(percentile) || percentile < 0 || percentile > 100) {
    return fail({
      code: 'INVALID_PERCENTILE',
      message: `Percentile must be a finite number in [0, 100], got ${percentile}`,
    });
  }

  const sortedEntries = [...histogram.counts].toSorted(([a], [b]) => a - b);
  return ok(computePercentileFromSortedBuckets(histogram, sortedEntries, percentile));
}

/**
Calculates standard benchmark percentiles (`p50`, `p75`, `p90`, `p99`, `p99_9`).
*/
export function getPercentiles(histogram: HdrHistogram): Result<PercentileSummary, HistogramError> {
  if (histogram.totalCount === 0) {
    return fail({
      code: 'EMPTY_HISTOGRAM',
      message: 'Cannot compute percentiles of an empty histogram',
    });
  }

  const sortedEntries = [...histogram.counts].toSorted(([a], [b]) => a - b);
  return ok({
    p50: computePercentileFromSortedBuckets(histogram, sortedEntries, 50),
    p75: computePercentileFromSortedBuckets(histogram, sortedEntries, 75),
    p90: computePercentileFromSortedBuckets(histogram, sortedEntries, 90),
    p99: computePercentileFromSortedBuckets(histogram, sortedEntries, 99),
    p99_9: computePercentileFromSortedBuckets(histogram, sortedEntries, 99.9),
  });
}

/**
Builds a structured JSON-serializable distribution snapshot from a populated HDR histogram.
*/
export function createDistributionSnapshot(
  name: string,
  histogram: HdrHistogram,
  recordedAt: string = Temporal.Now.instant().toString({ smallestUnit: 'millisecond' }),
): Result<DistributionSnapshot, HistogramError> {
  if (histogram.totalCount === 0) {
    return fail({
      code: 'EMPTY_HISTOGRAM',
      message: 'Cannot create a distribution snapshot from an empty histogram',
    });
  }

  const sortedEntries = [...histogram.counts].toSorted(([a], [b]) => a - b);
  const mean = histogram.sum / histogram.totalCount;
  const variance = Math.max(0, histogram.m2 / histogram.totalCount);

  return ok({
    schemaVersion: 1,
    name,
    unit: histogram.config.unit,
    recordedAt,
    count: histogram.totalCount,
    min: histogram.min,
    max: histogram.max,
    mean,
    stdDev: Math.sqrt(variance),
    percentiles: {
      p50: computePercentileFromSortedBuckets(histogram, sortedEntries, 50),
      p75: computePercentileFromSortedBuckets(histogram, sortedEntries, 75),
      p90: computePercentileFromSortedBuckets(histogram, sortedEntries, 90),
      p99: computePercentileFromSortedBuckets(histogram, sortedEntries, 99),
      p99_9: computePercentileFromSortedBuckets(histogram, sortedEntries, 99.9),
    },
    histogram: {
      lowestDiscernibleValue: histogram.config.lowestDiscernibleValue,
      highestTrackableValue: histogram.config.highestTrackableValue,
      significantFigures: histogram.config.significantFigures,
      buckets: sortedEntries.map(([countsIndex, count]) => ({
        ...countsIndexToBounds(histogram, countsIndex),
        count,
      })),
    },
  });
}

/**
Records raw samples into an HDR histogram and returns a distribution snapshot.
*/
export function summarizeSamples(
  name: string,
  samples: readonly number[],
  options: HdrHistogramOptions = {},
  recordedAt?: string,
): Result<DistributionSnapshot, HistogramError> {
  const emptyResult = createHdrHistogram(options);
  if (!emptyResult.ok) {
    return emptyResult;
  }
  const populatedResult = recordSamples(emptyResult.value, samples);
  return populatedResult.ok
    ? createDistributionSnapshot(name, populatedResult.value, recordedAt)
    : populatedResult;
}

/**
Serializes a distribution snapshot as formatted or compact JSON.
*/
export function exportSnapshotJson(snapshot: DistributionSnapshot, pretty = true): string {
  return JSON.stringify(snapshot, undefined, pretty ? 2 : undefined);
}

function validateSamplingOptions(
  options: SamplingOptions,
): Result<SamplingOptions, HistogramError> {
  if (!Number.isSafeInteger(options.iterations) || options.iterations <= 0) {
    return fail({
      code: 'INVALID_CONFIG',
      message: `iterations must be a positive safe integer, got ${options.iterations}`,
    });
  }
  const warmup = options.warmupIterations ?? 0;
  if (!Number.isSafeInteger(warmup) || warmup < 0) {
    return fail({
      code: 'INVALID_CONFIG',
      message: `warmupIterations must be a non-negative safe integer, got ${warmup}`,
    });
  }
  return ok(options);
}

/**
Measures a synchronous operation across warmup and measured iterations and returns its distribution snapshot.
*/
export function sampleSync(
  name: string,
  operation: () => unknown,
  options: SamplingOptions,
): Result<DistributionSnapshot, HistogramError> {
  const validated = validateSamplingOptions(options);
  if (!validated.ok) {
    return validated;
  }

  const warmupCount = validated.value.warmupIterations ?? 0;
  Array.from({ length: warmupCount }, operation);

  const samples = Array.from({ length: validated.value.iterations }, () => {
    const start = performance.now();
    operation();
    return performance.now() - start;
  });

  return summarizeSamples(
    name,
    samples,
    validated.value.histogramOptions,
    validated.value.recordedAt,
  );
}

async function runAsyncWarmup(remaining: number, operation: () => Promise<unknown>): Promise<void> {
  if (remaining <= 0) {
    return;
  }
  await operation();
  await runAsyncWarmup(remaining - 1, operation);
}

async function runAsyncSamples(
  remaining: number,
  operation: () => Promise<unknown>,
  collected: readonly number[],
): Promise<readonly number[]> {
  if (remaining <= 0) {
    return collected;
  }
  const start = performance.now();
  await operation();
  const elapsed = performance.now() - start;
  return runAsyncSamples(remaining - 1, operation, [...collected, elapsed]);
}

/**
Measures an asynchronous operation sequentially across warmup and measured iterations and returns its distribution snapshot.
*/
export async function sampleAsync(
  name: string,
  operation: () => Promise<unknown>,
  options: SamplingOptions,
): Promise<Result<DistributionSnapshot, HistogramError>> {
  const validated = validateSamplingOptions(options);
  if (!validated.ok) {
    return validated;
  }

  const warmupCount = validated.value.warmupIterations ?? 0;
  await runAsyncWarmup(warmupCount, operation);
  const samples = await runAsyncSamples(validated.value.iterations, operation, []);

  return summarizeSamples(
    name,
    samples,
    validated.value.histogramOptions,
    validated.value.recordedAt,
  );
}

#!/usr/bin/env node
/**
 * Offline performance benchmark for the hot paths of the Nuxt Skills runtime.
 *
 * Benchmarks (deterministic inputs from the fixture corpus, no network):
 *   corpus-load     loadCorpus + loadSourceRegistry + resolveCorpusSources
 *   snapshot-build  buildSnapshot into a fresh store per iteration
 *   snapshot-verify verifySnapshot of one prebuilt snapshot
 *   index-build     buildInvertedIndex over the manifest units' chunks
 *   query-rank      parseQuery + searchDocuments for the fixed pipeline queries
 *   pack            packHits for every query x budget
 *   mcp-roundtrip   in-process JSON-RPC tools/call search_docs (optional)
 *
 * Methodology: every benchmark runs in two interleaved, identical lanes after a
 * warmup. The ratio between the two lane p50s is the measured noise floor of
 * that benchmark; a run is valid only when the worst lane ratio is within the
 * noise ceiling (default 10%, half of the 20% regression budget). Absolute
 * milliseconds are recorded but never gated: the gate compares p50 ratios
 * against a registered baseline.
 *
 * Usage:
 *   node scripts/benchmark.mjs                      run and print the summary
 *   node scripts/benchmark.mjs --json-out run.json   also write the JSON report
 *   node scripts/benchmark.mjs --baseline b.json --fail-on-regression
 *   node scripts/benchmark.mjs --baseline b.json --fail-on-regression=1.25
 *   node scripts/benchmark.mjs --baseline b.json --simulate-regression 1.2
 *   node scripts/benchmark.mjs --register --baseline benchmark/baseline.json
 *
 * Exit codes: 0 success/pass/inconclusive, 1 regression, 2 usage or policy error.
 */
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { cpus, loadavg, tmpdir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  activateSession,
  buildInvertedIndex,
  buildSnapshot,
  catalogueSnapshot,
  indexDocuments,
  loadCorpus,
  loadSourceRegistry,
  packHits,
  resolveConfig,
  resolveCorpusSources,
  searchDocuments,
  serializeIndex,
  sha256,
  verifySnapshot,
} from "@nuxt-skills/core";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Repository root, resolved from this script's location. */
export const REPO_ROOT = resolve(HERE, "..");
/** The shared fixture corpus; the only benchmark input. */
export const CORPUS_ROOT = join(REPO_ROOT, "packages", "core", "test", "fixtures", "corpus");

export const BENCHMARK_SCHEMA = "nuxt-skills-benchmark";
export const BASELINE_SCHEMA = "nuxt-skills-benchmark-baseline";
export const SCHEMA_VERSION = 1;
/** Fail above a 20% p50 increase: the budget already recorded by QUALITY-GATES. */
export const DEFAULT_GATE_RATIO = 1.2;
/** A run is valid when lane-to-lane p50 spread is at most half the gate margin. */
export const DEFAULT_NOISE_CEILING = 0.1;

/** Fixed snapshot metadata so the built snapshot ID is reproducible. */
const FIXED_META = Object.freeze({
  createdAt: "2026-01-01T00:00:00.000Z",
  toolVersion: "0.0.0",
});

/** Queries shared with the search/pack goldens. */
const QUERIES = Object.freeze([
  "route middleware",
  "useFetch",
  "server route",
  "skill:nuxt-routing route",
  "source:nuxt-docs middleware",
  "the and of",
]);

/** Budget sweep applied to every query. */
const BUDGETS = Object.freeze([128, 64, 32, 1]);

/** A usage or gate-policy failure, distinguished from a benchmark error. */
export class BenchmarkPolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BenchmarkPolicyError";
    this.code = code;
  }
}

function compareStrings(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function median(values) {
  if (values.length === 0) throw new TypeError("median of an empty list");
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function round(value, decimals = 3) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Linear-interpolation quantile (R-7, the numpy/Excel default) over an
 * ascending array. p50/p95/p99 are always computed this way.
 */
export function quantile(sortedAscending, q) {
  if (!Array.isArray(sortedAscending) || sortedAscending.length === 0) {
    throw new TypeError("quantile needs a non-empty array");
  }
  if (typeof q !== "number" || !(q >= 0 && q <= 1)) throw new RangeError("quantile q must be 0..1");
  const position = (sortedAscending.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sortedAscending[lower];
  const weight = position - lower;
  return sortedAscending[lower] * (1 - weight) + sortedAscending[upper] * weight;
}

/** p50/p95/p99/min/max/mean of raw millisecond samples. */
export function summarizeSamples(samples) {
  if (!Array.isArray(samples) || samples.length === 0) throw new TypeError("no samples");
  const sorted = [...samples].sort((left, right) => left - right);
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    count: sorted.length,
    p50Ms: quantile(sorted, 0.5),
    p95Ms: quantile(sorted, 0.95),
    p99Ms: quantile(sorted, 0.99),
    minMs: sorted[0],
    maxMs: sorted[sorted.length - 1],
    meanMs: sum / sorted.length,
  };
}

/** Host description plus the fingerprint that scopes a baseline to one class. */
export function environmentInfo() {
  const list = cpus();
  const cpuModel = list[0]?.model ?? "unknown";
  const info = {
    node: process.version,
    nodeMajor: Number(process.versions.node.split(".")[0]),
    platform: process.platform,
    arch: process.arch,
    cpus: list.length,
    cpuModel,
    totalMemoryBytes: totalmem(),
    loadAverage: loadavg().map((value) => round(value, 3)),
  };
  info.fingerprint = "sha256:" + sha256([info.nodeMajor, info.platform, info.arch, info.cpus, info.cpuModel].join("|"));
  return info;
}

/* ------------------------------------------------------------------ */
/* Workload setup                                                      */
/* ------------------------------------------------------------------ */

function requiredLicence(document) {
  if (document.licence === null) throw new Error("document " + document.id + " has no licence");
  return document.licence;
}

/**
 * Build the shared fixture state once per run: one verified snapshot, its
 * chunks, one inverted index, the ranking metadata and the packed contents.
 */
function createSetup(scratchRoot) {
  const storeDir = join(scratchRoot, "setup-store");
  const built = buildSnapshot({ corpusRoot: CORPUS_ROOT, storeDir, meta: FIXED_META });
  const verification = verifySnapshot({ directory: built.directory, expectedId: built.id });
  const corpus = loadCorpus(CORPUS_ROOT);
  const bundle = loadSourceRegistry(
    join(CORPUS_ROOT, "sources", "registry.toml"),
    join(CORPUS_ROOT, "sources", "registry.lock.json"),
  );

  // The same catalogue, chunking and metadata the CLI and the MCP server use:
  // the benchmark must measure the shipped retrieval pipeline, not a variant.
  const catalogue = catalogueSnapshot(verification.directory, verification.manifest);
  const search = indexDocuments({
    documents: catalogue.documents,
    readText: (document) => catalogue.readText(document),
  });
  const contents = [...search.contentsByChunkId.values()]
    .map((entry) => ({
      chunkId: entry.chunkId,
      text: entry.text,
      sourceIds: [...entry.document.sourceIds],
      licence: requiredLicence(entry.document),
    }))
    .sort((left, right) => compareStrings(left.chunkId, right.chunkId));
  const rankings = QUERIES.map((query) => searchDocuments(search, { query, limit: 50 }).ranked);

  return {
    built,
    verification,
    corpus,
    bundle,
    catalogue,
    search,
    chunks: search.chunks,
    index: search.index,
    documents: search.documents,
    contents,
    rankings,
    workload: {
      corpusFiles: 12,
      skills: corpus.skills.length,
      references: corpus.references.length,
      units: verification.manifest.units.length,
      chunks: search.chunks.length,
      indexDocuments: search.index.documents.length,
      indexTerms: search.index.terms.length,
      serializedIndexBytes: Buffer.byteLength(serializeIndex(search.index), "utf8"),
    },
  };
}

/* ------------------------------------------------------------------ */
/* Benchmark definitions                                               */
/* ------------------------------------------------------------------ */

function iterationsFor(overrides, defaults) {
  const next = { ...defaults };
  if (overrides.iterations !== null) {
    next.minIterations = overrides.iterations;
    next.maxIterations = overrides.iterations;
  }
  if (overrides.warmup !== null) next.warmup = overrides.warmup;
  return next;
}

function buildCoreDefinitions(setup, settings) {
  const expectedSnapshotId = setup.built.id;
  const expectedIndexId = setup.index.id;
  const expectedCorpus = setup.corpus.skills.length + ":" + setup.corpus.references.length + ":" + setup.bundle.registry.sources.length;
  const expectedHits = setup.rankings.map((ranking) => ranking.hits.length);
  const expectedPacked = setup.rankings.map((ranking) =>
    BUDGETS.map((maxTokens) => packHits(ranking.hits, { maxTokens, contents: setup.contents }).packedCount),
  );

  const definitions = [
    {
      id: "corpus-load",
      description: "Load and validate the fixture corpus, registry and lockfile",
      workload: "loadCorpus + loadSourceRegistry + resolveCorpusSources",
      defaults: { warmup: 5, minIterations: 50, maxIterations: 500, targetMs: 600 },
      createLane: () => ({}),
      run: async () => {
        const corpus = loadCorpus(CORPUS_ROOT);
        const bundle = loadSourceRegistry(
          join(CORPUS_ROOT, "sources", "registry.toml"),
          join(CORPUS_ROOT, "sources", "registry.lock.json"),
        );
        resolveCorpusSources(corpus, bundle.registry);
        return corpus.skills.length + ":" + corpus.references.length + ":" + bundle.registry.sources.length;
      },
      check: (value) => {
        if (value !== expectedCorpus) throw new Error("corpus changed during the run: " + value);
      },
    },
    {
      id: "snapshot-build",
      description: "Build the immutable snapshot into a fresh store per iteration",
      workload: "buildSnapshot(fixture corpus, fixed meta) + commit",
      defaults: { warmup: 2, minIterations: 20, maxIterations: 100, targetMs: 1200 },
      createLane: () => {
        const root = mkdtempSync(join(settings.scratchRoot, "snapshot-build-"));
        return { root, counter: 0 };
      },
      run: async (lane) => {
        const storeDir = join(lane.root, String(lane.counter));
        lane.counter += 1;
        return buildSnapshot({ corpusRoot: CORPUS_ROOT, storeDir, meta: FIXED_META }).id;
      },
      check: (value) => {
        if (value !== expectedSnapshotId) throw new Error("snapshot ID changed during the run: " + value);
      },
      dispose: (lane) => rmSync(lane.root, { recursive: true, force: true }),
    },
    {
      id: "snapshot-verify",
      description: "Verify every unit and source pin of one stored snapshot",
      workload: "verifySnapshot(directory, expectedId)",
      defaults: { warmup: 3, minIterations: 40, maxIterations: 400, targetMs: 800 },
      createLane: () => ({}),
      run: async () => verifySnapshot({
        directory: setup.verification.directory,
        expectedId: setup.verification.id,
      }).id,
      check: (value) => {
        if (value !== expectedSnapshotId) throw new Error("verified ID changed during the run: " + value);
      },
    },
    {
      id: "index-build",
      description: "Build the content-addressed inverted index from the snapshot chunks",
      workload: "buildInvertedIndex(chunks)",
      defaults: { warmup: 5, minIterations: 60, maxIterations: 600, targetMs: 700 },
      createLane: () => ({}),
      run: async () => buildInvertedIndex({ chunks: setup.chunks }).id,
      check: (value) => {
        if (value !== expectedIndexId) throw new Error("index ID changed during the run: " + value);
      },
    },
    {
      id: "query-rank",
      description: "Parse and rank the fixed query set with BM25 over the index",
      workload: "parseQuery + searchDocuments(6 queries, limit 50)",
      defaults: { warmup: 5, minIterations: 60, maxIterations: 600, targetMs: 600 },
      createLane: () => ({}),
      run: async () => {
        let total = 0;
        for (const query of QUERIES) {
          total += searchDocuments(setup.search, { query, limit: 50 }).ranked.hits.length;
        }
        return total;
      },
      check: (value) => {
        const expected = expectedHits.reduce((total, hits) => total + hits, 0);
        if (value !== expected) throw new Error("ranked hit total changed during the run: " + value);
      },
    },
    {
      id: "pack",
      description: "Pack every ranked query into every budget",
      workload: "packHits(6 rankings x budgets 128/64/32/1)",
      defaults: { warmup: 5, minIterations: 60, maxIterations: 600, targetMs: 600 },
      createLane: () => ({}),
      run: async () => {
        let total = 0;
        for (const ranking of setup.rankings) {
          for (const maxTokens of BUDGETS) {
            total += packHits(ranking.hits, { maxTokens, contents: setup.contents }).packedCount;
          }
        }
        return total;
      },
      check: (value) => {
        const expected = expectedPacked.flat().reduce((total, count) => total + count, 0);
        if (value !== expected) throw new Error("packed chunk total changed during the run: " + value);
      },
    },
  ];

  return definitions.map((definition) => ({ ...definition, ...iterationsFor(settings, definition.defaults) }));
}

/**
 * In-process MCP round-trip: one pinned server, one tools/call per iteration.
 * This is the protocol and tool path without stdio framing or a subprocess.
 */
async function buildMcpDefinition(settings) {
  const { createMcpServer } = await import("@nuxt-skills/mcp");
  const root = mkdtempSync(join(settings.scratchRoot, "mcp-"));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(home);
  mkdirSync(project);
  const snapshotId = buildSnapshot({
    corpusRoot: CORPUS_ROOT,
    storeDir: join(home, "snapshots"),
    meta: FIXED_META,
  }).id;
  const config = resolveConfig({ overrides: { home }, cwd: project });
  activateSession({ config, snapshotId });

  const request = (id) => JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: {
      name: "search_docs",
      arguments: { query: "route middleware", maxTokens: 128, limit: 10 },
    },
  });

  return {
    id: "mcp-roundtrip",
    description: "One JSON-RPC tools/call search_docs round-trip, in process",
    workload: "createMcpServer(pinned snapshot) + handleLine(tools/call)",
    ...iterationsFor(settings, { warmup: 3, minIterations: 30, maxIterations: 300, targetMs: 500 }),
    createLane: () => ({
      server: createMcpServer({ snapshot: { cwd: project, overrides: { home } } }),
      id: 0,
    }),
    run: async (lane) => {
      lane.id += 1;
      const line = await lane.server.handleLine(request(lane.id));
      if (line === null) throw new Error("the MCP server returned no response");
      const response = JSON.parse(line);
      if (response.error !== undefined) {
        throw new Error("MCP error: " + JSON.stringify(response.error).slice(0, 200));
      }
      return response.result?.content?.[0]?.text ?? "";
    },
    check: (value) => {
      if (typeof value !== "string" || value.length === 0) throw new Error("empty MCP tool text");
    },
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}

/* ------------------------------------------------------------------ */
/* Measurement                                                         */
/* ------------------------------------------------------------------ */

async function timeOnce(definition, lane) {
  const started = performance.now();
  const value = await definition.run(lane);
  const elapsed = performance.now() - started;
  definition.check?.(value, lane);
  return elapsed;
}

/**
 * Warm up both lanes, then alternate them (order flips every pair) until the
 * iteration or time policy is met. Samples from both lanes are pooled for the
 * percentiles; the two lane p50s measure the noise floor.
 */
async function measureBenchmark(definition) {
  const laneA = await definition.createLane();
  const laneB = await definition.createLane();
  try {
    for (let i = 0; i < definition.warmup; i += 1) {
      await timeOnce(definition, laneA);
      await timeOnce(definition, laneB);
    }
    const samplesA = [];
    const samplesB = [];
    const started = performance.now();
    let iteration = 0;
    while (
      iteration < definition.minIterations ||
      (iteration < definition.maxIterations && performance.now() - started < definition.targetMs)
    ) {
      if (iteration % 2 === 0) {
        samplesA.push(await timeOnce(definition, laneA));
        samplesB.push(await timeOnce(definition, laneB));
      } else {
        samplesB.push(await timeOnce(definition, laneB));
        samplesA.push(await timeOnce(definition, laneA));
      }
      iteration += 1;
    }
    const laneStatsA = summarizeSamples(samplesA);
    const laneStatsB = summarizeSamples(samplesB);
    const combined = summarizeSamples([...samplesA, ...samplesB]);
    const laneRatio = Math.max(laneStatsA.p50Ms, laneStatsB.p50Ms) /
      Math.min(laneStatsA.p50Ms, laneStatsB.p50Ms) - 1;
    const memory = process.memoryUsage();
    return {
      id: definition.id,
      description: definition.description,
      workload: definition.workload,
      iterationsPerLane: samplesA.length,
      samples: combined.count,
      ...combined,
      laneP50Ms: [laneStatsA.p50Ms, laneStatsB.p50Ms],
      laneRatio,
      memory: { rssBytes: memory.rss, heapUsedBytes: memory.heapUsed },
    };
  } finally {
    definition.dispose?.(laneA);
    definition.dispose?.(laneB);
  }
}

function loadPerCpu(loadAverage, cpuCount) {
  return round(loadAverage[0] / cpuCount, 3);
}

/**
 * One full run: a fresh setup, every selected benchmark, and the validity
 * verdict derived from the measured noise floor (never from a guessed cutoff).
 */
async function measureRun(options) {
  const environment = environmentInfo();
  const loadStart = environment.loadAverage;
  const setup = createSetup(options.scratchRoot);
  const definitions = buildCoreDefinitions(setup, options);
  if (options.mcp) definitions.push(await buildMcpDefinition(options));
  const selected = definitions.filter(
    (definition) => options.only === null || options.only.includes(definition.id),
  );
  if (selected.length === 0) throw new BenchmarkPolicyError("UNKNOWN_BENCHMARK", "no benchmark selected");

  const benchmarks = {};
  for (const definition of selected) {
    benchmarks[definition.id] = await measureBenchmark(definition);
  }

  const loadEnd = loadavg().map((value) => round(value, 3));
  const noiseFloor = Math.max(...Object.values(benchmarks).map((benchmark) => benchmark.laneRatio));
  const reasons = [];
  const warnings = [];
  if (noiseFloor > options.noiseCeiling) {
    reasons.push(
      "noise floor " + (noiseFloor * 100).toFixed(1) + "% exceeds the " +
      (options.noiseCeiling * 100).toFixed(0) + "% ceiling",
    );
  }
  if (loadPerCpu(loadStart, environment.cpus) > 2) {
    warnings.push(
      "load average per CPU " + loadPerCpu(loadStart, environment.cpus) +
      " > 2: absolute times are not comparable across runs",
    );
  }
  return {
    schema: BENCHMARK_SCHEMA,
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    generatedBy: "scripts/benchmark.mjs",
    environment,
    settings: {
      warmup: options.warmup,
      iterations: options.iterations,
      noiseCeiling: options.noiseCeiling,
      gateRatio: options.threshold,
      mcp: options.mcp,
      only: options.only,
      simulatedRegression: options.simulateRegression,
    },
    workload: setup.workload,
    validity: {
      valid: noiseFloor <= options.noiseCeiling,
      noiseFloor,
      noiseCeiling: options.noiseCeiling,
      loadAverageStart: loadStart,
      loadAverageEnd: loadEnd,
      loadPerCpu: loadPerCpu(loadStart, environment.cpus),
      reasons,
      warnings,
    },
    benchmarks,
  };
}

/* ------------------------------------------------------------------ */
/* Baseline and gate                                                   */
/* ------------------------------------------------------------------ */

/** Schema/policy validation of a baseline document; returns error strings. */
export function validateBaseline(value) {
  const errors = [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ["baseline must be a JSON object"];
  }
  if (value.schema !== BASELINE_SCHEMA) errors.push("schema must be " + BASELINE_SCHEMA);
  if (value.schemaVersion !== SCHEMA_VERSION) errors.push("schemaVersion must be " + SCHEMA_VERSION);
  if (typeof value.provisional !== "boolean") errors.push("provisional must be a boolean");
  const environment = value.environment;
  if (typeof environment !== "object" || environment === null) {
    errors.push("environment is required");
  } else if (typeof environment.fingerprint !== "string" || !/^sha256:[0-9a-f]{64}$/.test(environment.fingerprint)) {
    errors.push("environment.fingerprint must be sha256:<64 hex>");
  }
  if (value.stability !== undefined) {
    const spread = value.stability?.betweenRunSpreadMax;
    if (spread !== null && (typeof spread !== "number" || !Number.isFinite(spread) || spread < 0)) {
      errors.push("stability.betweenRunSpreadMax must be null or a non-negative number");
    }
  }
  if (typeof value.benchmarks !== "object" || value.benchmarks === null || Array.isArray(value.benchmarks)) {
    errors.push("benchmarks must be an object");
    return errors;
  }
  if (Object.keys(value.benchmarks).length === 0) {
    errors.push("benchmarks must not be empty: a baseline needs at least one measured benchmark");
    return errors;
  }
  for (const [id, entry] of Object.entries(value.benchmarks)) {
    if (typeof entry !== "object" || entry === null) {
      errors.push("benchmarks." + id + " must be an object");
      continue;
    }
    for (const field of ["p50Ms", "p95Ms"]) {
      if (typeof entry[field] !== "number" || !Number.isFinite(entry[field]) || entry[field] <= 0) {
        errors.push("benchmarks." + id + "." + field + " must be a positive finite number");
      }
    }
    if (typeof entry.p95Ms === "number" && typeof entry.p50Ms === "number" && entry.p95Ms < entry.p50Ms) {
      errors.push("benchmarks." + id + ".p95Ms must be >= p50Ms");
    }
    for (const field of ["betweenRunSpread", "betweenRunSpreadP95"]) {
      const spread = entry[field];
      if (spread !== undefined && spread !== null) {
        if (typeof spread !== "number" || !Number.isFinite(spread) || spread < 0) {
          errors.push("benchmarks." + id + "." + field + " must be null or a non-negative number");
        }
      }
    }
    for (const field of ["runP50Ms", "runP95Ms", "runP99Ms"]) {
      const samples = entry[field];
      if (samples === undefined) continue;
      if (
        !Array.isArray(samples) ||
        samples.length === 0 ||
        samples.some((sample) => typeof sample !== "number" || !Number.isFinite(sample) || sample <= 0)
      ) {
        errors.push("benchmarks." + id + "." + field + " must be a non-empty array of positive finite numbers");
      } else if (value.provisional === false && samples.length < 3) {
        errors.push("benchmarks." + id + "." + field + " needs at least three runs for a non-provisional baseline");
      }
    }
    if (value.provisional === false && entry.runP50Ms === undefined) {
      errors.push("benchmarks." + id + ".runP50Ms is required for a non-provisional baseline");
    }
  }
  // A clean baseline cannot contain a row that is noisier than the ceiling:
  // that row could never gate, so claiming it is clean would be a false green.
  const noiseCeiling = value.settings?.noiseCeiling;
  if (value.provisional === false && typeof noiseCeiling === "number") {
    for (const [id, entry] of Object.entries(value.benchmarks)) {
      if (typeof entry.betweenRunSpread !== "number" || entry.betweenRunSpread > noiseCeiling) {
        errors.push(
          "benchmarks." + id + ".betweenRunSpread must be within the noise ceiling unless the baseline is provisional",
        );
      }
    }
  }
  return errors;
}

/**
 * Compare a run against a baseline.
 *
 * Regressions are p50 ratios above the threshold. A run whose noise floor
 * exceeds the ceiling, or whose environment fingerprint differs from the
 * baseline, is INCONCLUSIVE instead of a false pass or a false failure. The
 * simulation factor (tests only) is applied to the current p50 before the
 * comparison and is recorded in the result.
 */
export function evaluateGate(baseline, report, options = {}) {
  if (baseline === null || baseline === undefined) {
    throw new BenchmarkPolicyError(
      "BASELINE_REQUIRED",
      "no baseline registered: a threshold only exists after a baseline is measured",
    );
  }
  const errors = validateBaseline(baseline);
  if (errors.length > 0) {
    throw new BenchmarkPolicyError("BASELINE_INVALID", "invalid baseline: " + errors.join("; "));
  }
  const threshold = options.threshold ?? DEFAULT_GATE_RATIO;
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold <= 1) {
    throw new BenchmarkPolicyError("THRESHOLD_INVALID", "the regression threshold must be a number > 1");
  }
  const simulatedRegression = options.simulateRegression ?? 1;
  if (typeof simulatedRegression !== "number" || !Number.isFinite(simulatedRegression) || simulatedRegression < 1) {
    throw new BenchmarkPolicyError("SIMULATION_INVALID", "the simulated regression factor must be >= 1");
  }

  const environmentMatch = baseline.environment.fingerprint === report.environment?.fingerprint;
  // A changed benchmark set makes the stored p50s incomparable, even when the
  // environment fingerprint still matches.
  const workloadMatch = baseline.workload !== undefined &&
    report.workload !== undefined &&
    isDeepStrictEqual(baseline.workload, report.workload);
  const runValid = report.validity?.valid === true;
  // A provisional baseline has fewer than three clean runs: it can inform,
  // never gate.
  const baselineProvisional = baseline.provisional === true;
  const noiseCeiling = baseline.settings?.noiseCeiling ?? DEFAULT_NOISE_CEILING;
  const rows = [];
  const missing = [];
  const unbudgeted = [];
  for (const [id, base] of Object.entries(baseline.benchmarks)) {
    const current = report.benchmarks?.[id];
    if (current === undefined) {
      missing.push(id);
      continue;
    }
    const ratio = (current.p50Ms * simulatedRegression) / base.p50Ms;
    // A row is gateable only when its own baseline spread is a measured number
    // within the ceiling: a missing spread (one run) or a non-number is not
    // evidence of stability.
    const reliable = typeof base.betweenRunSpread === "number" && base.betweenRunSpread <= noiseCeiling;
    // REQ-NF-006 asks the regression test to compare p95. It is gated with the
    // same budget, but only for a row whose baseline p95 spread is measured and
    // within the ceiling (DEC-018).
    const p95Measured =
      typeof current.p95Ms === "number" && typeof base.p95Ms === "number" && base.p95Ms > 0;
    const p95Ratio = p95Measured ? (current.p95Ms * simulatedRegression) / base.p95Ms : null;
    const p95Reliable =
      p95Measured && typeof base.betweenRunSpreadP95 === "number" && base.betweenRunSpreadP95 <= noiseCeiling;
    rows.push({
      id,
      baselineP50Ms: base.p50Ms,
      currentP50Ms: current.p50Ms,
      simulatedP50Ms: current.p50Ms * simulatedRegression,
      ratio,
      reliable,
      baselineSpread: base.betweenRunSpread ?? null,
      baselineP95Ms: base.p95Ms,
      currentP95Ms: current.p95Ms,
      p95Ratio,
      p95Reliable,
      baselineSpreadP95: base.betweenRunSpreadP95 ?? null,
      // At the budget is a failure: 1.20 means the 20% margin is used up.
      status: ratio >= threshold ? "regressed" : "ok",
      p95Status: p95Ratio !== null && p95Ratio >= threshold ? "regressed" : "ok",
    });
  }
  for (const id of Object.keys(report.benchmarks ?? {})) {
    if (!(id in baseline.benchmarks)) unbudgeted.push(id);
  }
  // The simulation is a test-only path: it exercises the threshold arithmetic
  // on every row even when the baseline row is too noisy to gate for real.
  const regressions = rows
    .filter(
      (row) =>
        (row.status === "regressed" && (row.reliable || simulatedRegression !== 1)) ||
        (row.p95Status === "regressed" && (row.p95Reliable || simulatedRegression !== 1)),
    )
    .map((row) => row.id);
  const unreliableRegressions = simulatedRegression === 1
    ? rows
        .filter(
          (row) =>
            (row.status === "regressed" && !row.reliable) ||
            (row.p95Status === "regressed" && !row.p95Reliable),
        )
        .map((row) => row.id)
    : [];
  const unreliable = rows.filter((row) => !row.reliable).map((row) => row.id);
  const gateableRows = rows.filter((row) => row.reliable).length;
  const p95GateableRows = rows.filter((row) => row.p95Reliable).length;
  const reasons = [];
  if (!environmentMatch) {
    reasons.push("environment fingerprint differs from the baseline: ratios are not comparable");
  } else if (!workloadMatch) {
    reasons.push("workload differs from the baseline: ratios are not comparable");
  } else if (baselineProvisional) {
    // Report why the baseline is provisional (fewer than three valid runs,
    // rows above the ceiling, a stale workload): a generic message would
    // hide the actual reason.
    const recorded = Array.isArray(baseline.provisionalReasons) && baseline.provisionalReasons.length > 0
      ? baseline.provisionalReasons.join("; ")
      : "fewer than three valid runs or rows above the noise ceiling";
    reasons.push("the baseline is provisional (" + recorded + "): the gate is inconclusive");
  } else if (rows.length === 0) {
    reasons.push("the baseline has no row measured in this run: the gate is inconclusive");
  } else if (!runValid && simulatedRegression === 1) {
    reasons.push(
      "run is not valid (noise floor " + ((report.validity?.noiseFloor ?? 0) * 100).toFixed(1) +
      "% > ceiling): the gate is inconclusive",
    );
  }
  for (const row of rows) {
    if (!row.reliable) {
      const spread = typeof row.baselineSpread === "number"
        ? "varies between runs by " + (row.baselineSpread * 100).toFixed(1) + "% > ceiling"
        : "has no measured between-run spread";
      reasons.push("baseline row " + row.id + " " + spread + ": not gated");
    }
    if (!row.p95Reliable) {
      const spread = typeof row.baselineSpreadP95 === "number"
        ? "varies between runs by " + (row.baselineSpreadP95 * 100).toFixed(1) + "% > ceiling"
        : "has no measured p95 between-run spread";
      reasons.push("baseline row " + row.id + " p95 " + spread + ": p95 not gated");
    }
  }
  if (rows.length > 0 && gateableRows === 0 && p95GateableRows === 0) {
    reasons.push("no gateable rows: every baseline row exceeds the noise ceiling for p50 and p95");
  }
  if (unreliableRegressions.length > 0) {
    reasons.push("regression only on unreliable row(s): " + unreliableRegressions.join(", "));
  }
  if (missing.length > 0) reasons.push("not measured in this run: " + missing.join(", "));
  if (unbudgeted.length > 0) reasons.push("not in the baseline: " + unbudgeted.join(", "));

  // One contract: a comparable environment and workload are required; a
  // measured regression fails only from a valid run (the simulation proves the
  // threshold arithmetic on purpose); PASS needs every row measured, gateable
  // and within budget.
  const simulated = simulatedRegression !== 1;
  let status = "pass";
  if (!environmentMatch || !workloadMatch || baselineProvisional) {
    status = "inconclusive";
  } else if (rows.length === 0) {
    // A baseline that measures nothing is never a pass, simulation or not.
    status = "inconclusive";
  } else if (regressions.length > 0) {
    status = simulated || runValid ? "fail" : "inconclusive";
  } else if (missing.length > 0 || unreliable.length > 0 || !runValid) {
    status = "inconclusive";
  }
  return {
    status,
    threshold,
    simulatedRegression,
    environmentMatch,
    workloadMatch,
    runValid,
    rows,
    regressions,
    unreliable,
    unreliableRegressions,
    gateableRows,
    p95GateableRows,
    missing,
    unbudgeted,
    reasons,
  };
}

export function composeBaseline(runs, chosen, options) {
  const benchmarks = {};
  const ids = Object.keys(chosen[0].benchmarks).filter((id) =>
    chosen.every((run) => run.benchmarks[id] !== undefined),
  );
  for (const id of ids) {
    const entries = chosen.map((run) => run.benchmarks[id]);
    const p50s = entries.map((entry) => entry.p50Ms);
    const p95s = entries.map((entry) => entry.p95Ms);
    benchmarks[id] = {
      p50Ms: median(p50s),
      p95Ms: median(p95s),
      p99Ms: median(entries.map((entry) => entry.p99Ms)),
      laneRatioMax: Math.max(...entries.map((entry) => entry.laneRatio)),
      betweenRunSpread: p50s.length < 2
        ? null
        : (Math.max(...p50s) - Math.min(...p50s)) / Math.min(...p50s),
      betweenRunSpreadP95: p95s.length < 2
        ? null
        : (Math.max(...p95s) - Math.min(...p95s)) / Math.min(...p95s),
      runP50Ms: p50s.map((value) => round(value, 4)),
      runP95Ms: p95s.map((value) => round(value, 4)),
      runP99Ms: entries.map((entry) => round(entry.p99Ms, 4)),
      samples: Math.min(...entries.map((entry) => entry.samples)),
    };
  }
  const spreads = Object.values(benchmarks)
    .map((entry) => entry.betweenRunSpread)
    .filter((spread) => spread !== null);
  const spreadsP95 = Object.values(benchmarks)
    .map((entry) => entry.betweenRunSpreadP95)
    .filter((spread) => spread !== null);
  const validRuns = runs.filter((run) => run.validity.valid).length;
  // A row whose own between-run spread exceeds the ceiling cannot gate: a
  // baseline that claims to be clean while carrying such rows would be a
  // false green, so registration marks the whole baseline provisional.
  const unreliableBenchmarks = Object.entries(benchmarks)
    .filter(([, entry]) => typeof entry.betweenRunSpread !== "number" || entry.betweenRunSpread > options.noiseCeiling)
    .map(([id]) => id);
  const provisionalReasons = [];
  if (validRuns < 3) provisionalReasons.push("fewer than three valid runs");
  if (unreliableBenchmarks.length > 0) {
    provisionalReasons.push("rows above the noise ceiling: " + unreliableBenchmarks.join(", "));
  }
  const first = chosen[0];
  return {
    schema: BASELINE_SCHEMA,
    schemaVersion: SCHEMA_VERSION,
    registeredAt: new Date().toISOString(),
    generatedBy: "scripts/benchmark.mjs --register",
    // Three clean runs and every row within the noise ceiling are required:
    // one or two runs, or a noisy row, make the baseline informative only.
    provisional: provisionalReasons.length > 0,
    provisionalReasons,
    runsRequested: options.runs,
    runsUsed: chosen.length,
    validRuns,
    environment: first.environment,
    settings: first.settings,
    workload: first.workload,
    stability: {
      runs: chosen.length,
      noiseCeiling: options.noiseCeiling,
      betweenRunSpreadMax: spreads.length === 0 ? null : Math.max(...spreads),
      betweenRunSpreadP95Max: spreadsP95.length === 0 ? null : Math.max(...spreadsP95),
      unreliableBenchmarks,
    },
    runSummaries: runs.map((run) => ({
      generatedAt: run.generatedAt,
      valid: run.validity.valid,
      noiseFloor: run.validity.noiseFloor,
      loadAverage: run.validity.loadAverageStart,
      reasons: run.validity.reasons,
    })),
    benchmarks,
  };
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

const HELP = `Usage: node scripts/benchmark.mjs [options]

  --json-out <file>           Write the JSON report to a file
  --json                     Print the JSON report instead of the summary
  --baseline <file>          Registered baseline to compare against
  --fail-on-regression[=R]   Fail (exit 1) when a p50 ratio exceeds R (default 1.20)
  --simulate-regression <f>  Multiply current p50 by f before the comparison
  --register                 Measure and write a baseline (needs --baseline)
  --runs <n>                 Runs used by --register (default 3)
  --allow-provisional        Write the baseline even when fewer than --runs are valid
                             (a row above the noise ceiling always marks it provisional)
  --force                    Overwrite an existing baseline with --register
  --iterations <n>           Override the measured iterations per lane
  --warmup <n>               Override the warmup iterations per lane
  --noise-ceiling <ratio>    Max lane p50 spread for a valid run (default 0.10)
  --no-mcp                   Skip the in-process MCP round-trip
  --only <id,id>             Run only these benchmarks
  --help                     Show this help
`;

function parseArgs(argv) {
  const options = {
    baseline: null,
    register: false,
    allowProvisional: false,
    force: false,
    runs: 3,
    failOnRegression: false,
    threshold: DEFAULT_GATE_RATIO,
    simulateRegression: 1,
    jsonOut: null,
    json: false,
    iterations: null,
    warmup: null,
    noiseCeiling: DEFAULT_NOISE_CEILING,
    mcp: true,
    only: null,
    help: false,
  };
  const numberValue = (raw, name) => {
    const value = Number(raw);
    if (!Number.isFinite(value)) throw new BenchmarkPolicyError("USAGE", name + " needs a number, got: " + raw);
    return value;
  };
  const nextValue = (index, name) => {
    const value = argv[index + 1];
    if (value === undefined) throw new BenchmarkPolicyError("USAGE", name + " needs a value");
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--json-out") options.jsonOut = nextValue(i++, "--json-out");
    else if (arg.startsWith("--json-out=")) options.jsonOut = arg.slice("--json-out=".length);
    else if (arg === "--baseline") options.baseline = nextValue(i++, "--baseline");
    else if (arg.startsWith("--baseline=")) options.baseline = arg.slice("--baseline=".length);
    else if (arg === "--register") options.register = true;
    else if (arg === "--allow-provisional") options.allowProvisional = true;
    else if (arg === "--force") options.force = true;
    else if (arg === "--runs") options.runs = numberValue(nextValue(i++, "--runs"), "--runs");
    else if (arg === "--fail-on-regression") options.failOnRegression = true;
    else if (arg.startsWith("--fail-on-regression=")) {
      options.failOnRegression = true;
      options.threshold = numberValue(arg.slice("--fail-on-regression=".length), "--fail-on-regression");
    } else if (arg === "--simulate-regression") {
      options.simulateRegression = numberValue(nextValue(i++, "--simulate-regression"), "--simulate-regression");
    } else if (arg.startsWith("--simulate-regression=")) {
      options.simulateRegression = numberValue(arg.slice("--simulate-regression=".length), "--simulate-regression");
    } else if (arg === "--iterations") options.iterations = numberValue(nextValue(i++, "--iterations"), "--iterations");
    else if (arg === "--warmup") options.warmup = numberValue(nextValue(i++, "--warmup"), "--warmup");
    else if (arg === "--noise-ceiling") options.noiseCeiling = numberValue(nextValue(i++, "--noise-ceiling"), "--noise-ceiling");
    else if (arg === "--no-mcp") options.mcp = false;
    else if (arg === "--only") {
      options.only = nextValue(i++, "--only").split(",").map((id) => id.trim()).filter(Boolean);
    } else if (arg.startsWith("--only=")) {
      options.only = arg.slice("--only=".length).split(",").map((id) => id.trim()).filter(Boolean);
    } else {
      throw new BenchmarkPolicyError("USAGE", "unknown option: " + arg);
    }
  }
  if (options.register && options.baseline === null) {
    throw new BenchmarkPolicyError("USAGE", "--register needs --baseline <file>");
  }
  if (options.register && options.simulateRegression !== 1) {
    throw new BenchmarkPolicyError("USAGE", "--register cannot record a simulated regression");
  }
  if (options.failOnRegression && options.baseline === null) {
    throw new BenchmarkPolicyError("BASELINE_REQUIRED", "--fail-on-regression needs --baseline <file>");
  }
  if (options.iterations !== null && (!Number.isInteger(options.iterations) || options.iterations < 3)) {
    throw new BenchmarkPolicyError("USAGE", "--iterations must be an integer >= 3");
  }
  if (options.warmup !== null && (!Number.isInteger(options.warmup) || options.warmup < 0)) {
    throw new BenchmarkPolicyError("USAGE", "--warmup must be a non-negative integer");
  }
  if (!(options.noiseCeiling > 0 && options.noiseCeiling < 1)) {
    throw new BenchmarkPolicyError("USAGE", "--noise-ceiling must be between 0 and 1");
  }
  if (!Number.isInteger(options.runs) || options.runs < 1) {
    throw new BenchmarkPolicyError("USAGE", "--runs must be an integer >= 1");
  }
  return options;
}

function formatMs(value) {
  return value >= 10 ? value.toFixed(1) : value.toFixed(3);
}

function printSummary(report) {
  const environment = report.environment;
  const out = [];
  out.push("Nuxt Skills benchmark · " + environment.platform + " " + environment.arch + " · " + environment.cpus + " CPUs · Node " + environment.node);
  out.push("CPU: " + environment.cpuModel);
  out.push("load average: " + report.validity.loadAverageStart.join(" ") + " (start) · " + report.validity.loadAverageEnd.join(" ") + " (end) · " + report.validity.loadPerCpu + "/CPU");
  out.push(
    "run: " + (report.validity.valid ? "VALID" : "INVALID") +
    " · noise floor " + (report.validity.noiseFloor * 100).toFixed(1) +
    "% · ceiling " + (report.validity.noiseCeiling * 100).toFixed(0) + "%",
  );
  for (const reason of report.validity.reasons) out.push("  - " + reason);
  for (const warning of report.validity.warnings) out.push("  ! " + warning);
  const workload = report.workload;
  out.push(
    "workload: " + workload.units + " units · " + workload.chunks + " chunks · " +
    workload.indexDocuments + " documents · " + workload.indexTerms + " terms · " +
    workload.serializedIndexBytes + " B serialized index",
  );
  out.push("");
  out.push("benchmark        p50 ms   p95 ms   p99 ms    min     max  laneΔ      n");
  for (const benchmark of Object.values(report.benchmarks)) {
    out.push(
      [
        benchmark.id.padEnd(16),
        formatMs(benchmark.p50Ms).padStart(7),
        formatMs(benchmark.p95Ms).padStart(8),
        formatMs(benchmark.p99Ms).padStart(8),
        formatMs(benchmark.minMs).padStart(6),
        formatMs(benchmark.maxMs).padStart(7),
        ((benchmark.laneRatio * 100).toFixed(1) + "%").padStart(7),
        String(benchmark.samples).padStart(5),
      ].join(" "),
    );
  }
  process.stdout.write(out.join("\n") + "\n");
}

function printGate(gate) {
  const out = [];
  out.push("");
  out.push(
    "baseline: " + gate.status.toUpperCase() +
    " · threshold " + gate.threshold.toFixed(2) +
    " · simulation x" + gate.simulatedRegression.toFixed(2) +
    " · environment " + (gate.environmentMatch ? "match" : "MISMATCH") +
    " · run " + (gate.runValid ? "valid" : "invalid"),
  );
  out.push("gateable rows: p50 " + gate.gateableRows + " · p95 " + gate.p95GateableRows);
  for (const reason of gate.reasons) out.push("  - " + reason);
  out.push("benchmark          baseline    current   p50 ratio  p95 ratio  status");
  for (const row of gate.rows) {
    const status =
      row.status === "regressed"
        ? row.reliable
          ? "REGRESSED"
          : "REGRESSED (ungated)"
        : row.p95Status === "regressed"
          ? row.p95Reliable
            ? "P95 REGRESSED"
            : "P95 REGRESSED (ungated)"
          : "ok";
    out.push(
      [
        row.id.padEnd(17),
        row.baselineP50Ms.toFixed(3).padStart(9),
        row.currentP50Ms.toFixed(3).padStart(10),
        row.ratio.toFixed(3).padStart(10),
        (row.p95Ratio === null ? "-" : row.p95Ratio.toFixed(3)).padStart(10),
        " " + status,
      ].join(" "),
    );
  }
  process.stdout.write(out.join("\n") + "\n");
}

/** Read and parse a baseline, mapping I/O and JSON failures to policy errors. */
function readBaselineFile(file) {
  let text;
  try {
    text = readFileSync(resolve(file), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new BenchmarkPolicyError("BASELINE_NOT_FOUND", "baseline file not found: " + file);
    }
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new BenchmarkPolicyError("BASELINE_INVALID", "baseline is not valid JSON: " + file);
  }
}

function writeJsonAtomic(file, value) {
  const absolute = resolve(file);
  mkdirSync(dirname(absolute), { recursive: true });
  const temporary = absolute + ".tmp-" + process.pid;
  writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", "utf8");
  renameSync(temporary, absolute);
}

async function registerBaseline(options) {
  const destination = resolve(options.baseline);
  if (options.force === false) {
    try {
      readFileSync(destination);
      throw new BenchmarkPolicyError(
        "BASELINE_EXISTS",
        options.baseline + " already exists; pass --force to replace a registered baseline",
      );
    } catch (error) {
      if (error instanceof BenchmarkPolicyError) throw error;
      if (error.code !== "ENOENT") throw error;
    }
  }
  const runs = [];
  for (let index = 0; index < options.runs; index += 1) {
    const report = await measureRun(options);
    runs.push(report);
    printSummary(report);
    process.stdout.write("\nrun " + (index + 1) + "/" + options.runs + ": " + (report.validity.valid ? "valid" : "invalid") + "\n\n");
  }
  const valid = runs.filter((run) => run.validity.valid);
  if (valid.length < 3 && !options.allowProvisional) {
    throw new BenchmarkPolicyError(
      "BASELINE_NOT_CLEAN",
      "only " + valid.length + "/" + options.runs + " runs were valid and a baseline needs three; rerun on a quieter host or pass --allow-provisional to record a provisional baseline",
    );
  }
  const chosen = valid.length > 0 ? valid : runs;
  const baseline = composeBaseline(runs, chosen, options);
  writeJsonAtomic(destination, baseline);
  process.stdout.write(
    "\nbaseline written to " + options.baseline +
    " · " + (baseline.provisional ? "PROVISIONAL" : "clean") +
    " · " + baseline.runsUsed + "/" + baseline.runsRequested + " runs used · " +
    baseline.validRuns + " valid\n",
  );
  for (const reason of baseline.provisionalReasons ?? []) {
    process.stdout.write("  provisional: " + reason + "\n");
  }
  for (const [id, entry] of Object.entries(baseline.benchmarks)) {
    process.stdout.write("  " + id.padEnd(16) + " p50 " + formatMs(entry.p50Ms).padStart(8) + " ms · p95 " + formatMs(entry.p95Ms).padStart(8) + " ms\n");
  }
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(HELP);
    return 0;
  }
  options.scratchRoot = mkdtempSync(join(tmpdir(), "nuxt-skills-benchmark-"));
  try {
    if (options.register) {
      await registerBaseline(options);
      return 0;
    }
    const report = await measureRun(options);
    let gate = null;
    if (options.baseline !== null) {
      const baseline = readBaselineFile(options.baseline);
      gate = evaluateGate(baseline, report, {
        threshold: options.threshold,
        simulateRegression: options.simulateRegression,
      });
      report.gate = gate;
    }
    if (options.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } else {
      printSummary(report);
      if (gate !== null) printGate(gate);
    }
    if (options.jsonOut !== null) writeJsonAtomic(options.jsonOut, report);
    if (gate !== null && gate.status === "fail" && options.failOnRegression) return 1;
    return 0;
  } finally {
    rmSync(options.scratchRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof BenchmarkPolicyError) {
      process.stderr.write("benchmark: " + error.message + "\n");
      process.exitCode = error.code === "USAGE" ||
        error.code.startsWith("BASELINE") ||
        error.code === "THRESHOLD_INVALID" ||
        error.code === "SIMULATION_INVALID"
        ? 2
        : 1;
    } else {
      throw error;
    }
  }
}

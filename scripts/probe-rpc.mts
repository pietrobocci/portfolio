// Health probe for the batch-certify demo's event history.
//
// Runs on a schedule in CI, with no model involved. It is the cheap half of
// the loop: it decides whether something is wrong, and only then is an agent
// woken up.
//
// What it checks, and why that and not "did the request error":
//
//   An endpoint that has pruned the deployment block can answer an
//   eth_getLogs call with an empty array and HTTP 200. The page then renders
//   "No certificates issued yet" and looks fine. That is the failure mode
//   worth catching, so the assertion is a COUNT against a recorded baseline,
//   not the absence of an exception. Events only accumulate on a chain, so
//   "at least as many as last time" is always a safe expectation; fewer
//   means the endpoint is lying.
//
// It deliberately imports SEPOLIA_RPC_ENDPOINTS, the deployment and the scan
// itself from the app, so changing rpc.ts changes exactly what gets probed.
//
// Usage:
//   tsx scripts/probe-rpc.mts                 # check, exit non-zero on failure
//   tsx scripts/probe-rpc.mts --write-baseline # record today's counts
//   tsx scripts/probe-rpc.mts --json           # machine-readable report only

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";

import { contractAbi } from "../src/features/batch-certify/abi";
import {
  SEPOLIA_CHAIN_ID,
  deploymentFor,
} from "../src/features/batch-certify/lib/deployments";
import { SEPOLIA_RPC_ENDPOINTS } from "../src/features/batch-certify/lib/rpc";
import {
  scanEvents,
  type HistoryReader,
} from "../src/features/batch-certify/lib/scanHistory";

const HERE = dirname(fileURLToPath(import.meta.url));
const BASELINE_PATH = join(HERE, "rpc-baseline.json");

/** Attempts per endpoint before it is called broken. */
const MAX_ATTEMPTS = 3;
/** Delay before the first retry, in milliseconds; doubles each attempt. */
const BACKOFF_MS = 4_000;
/** Per-endpoint budget for the whole scan, in milliseconds. */
const TIMEOUT_MS = 90_000;

/** Counts recorded by a known-good run, per provider. */
type Baseline = {
  recordedAt: string;
  /** Lowest event counts every provider must still be able to serve. */
  issued: number;
  revoked: number;
};

/** What one endpoint did when probed. */
type EndpointReport = {
  provider: string;
  url: string;
  ok: boolean;
  issued: number;
  revoked: number;
  rangeCount: number;
  attempts: number;
  elapsedMs: number;
  /** Failure text, truncated: it is third-party output, not ours. */
  error?: string;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Shortens third-party error text to a single bounded line.
 *
 * The probe's output is fed to an agent prompt and published in a public
 * CI log, so an endpoint must not be able to inject a wall of text, or
 * instructions, into either.
 */
function briefError(cause: unknown): string {
  const text = cause instanceof Error ? cause.message : String(cause);
  return text.replace(/\s+/g, " ").slice(0, 300);
}

/** Chain access for one endpoint, in the shape the shared scan expects. */
function readerFor(url: string, address: `0x${string}`): HistoryReader {
  const client = createPublicClient({
    chain: sepolia,
    transport: http(url, { timeout: TIMEOUT_MS, retryCount: 0 }),
  });

  return {
    getBlockNumber: () => client.getBlockNumber(),
    getEvents: (eventName, range) =>
      client.getContractEvents({
        address,
        abi: contractAbi,
        eventName,
        ...range,
      }),
    getBlockTimestamp: async (blockNumber) =>
      (await client.getBlock({ blockNumber })).timestamp,
  };
}

/**
 * Scans one endpoint, retrying transient failures.
 *
 * Retries exist because CI runners share outbound IPs with every other job
 * on the platform: a single HTTP 429 says more about the neighbours than
 * about the endpoint. A provider is only reported broken after it has failed
 * {@link MAX_ATTEMPTS} times with growing gaps between tries.
 */
async function probeEndpoint(
  provider: string,
  url: string,
  address: `0x${string}`,
  fromBlock: bigint,
): Promise<EndpointReport> {
  const started = Date.now();
  let lastError = "";

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const scan = await scanEvents(readerFor(url, address), fromBlock);
      return {
        provider,
        url,
        ok: true,
        issued: scan.issued.length,
        revoked: scan.revoked.length,
        rangeCount: scan.rangeCount,
        attempts: attempt,
        elapsedMs: Date.now() - started,
      };
    } catch (cause) {
      lastError = briefError(cause);
      if (attempt < MAX_ATTEMPTS) await sleep(BACKOFF_MS * 2 ** (attempt - 1));
    }
  }

  return {
    provider,
    url,
    ok: false,
    issued: 0,
    revoked: 0,
    rangeCount: 0,
    attempts: MAX_ATTEMPTS,
    elapsedMs: Date.now() - started,
    error: lastError,
  };
}

function readBaseline(): Baseline | undefined {
  try {
    return JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Baseline;
  } catch {
    return undefined;
  }
}

async function main(): Promise<number> {
  const writeBaseline = process.argv.includes("--write-baseline");
  const jsonOnly = process.argv.includes("--json");
  const log = (line: string) => {
    if (!jsonOnly) console.log(line);
  };

  const deployment = deploymentFor(SEPOLIA_CHAIN_ID);
  if (!deployment) {
    console.error("No Sepolia deployment configured; nothing to probe.");
    return 1;
  }

  log(`Probing ${SEPOLIA_RPC_ENDPOINTS.length} endpoint(s) for ${deployment.address}`);
  log(`from block ${deployment.fromBlock}\n`);

  const reports: EndpointReport[] = [];
  for (const endpoint of SEPOLIA_RPC_ENDPOINTS) {
    const report = await probeEndpoint(
      endpoint.provider,
      endpoint.url,
      deployment.address,
      deployment.fromBlock,
    );
    reports.push(report);
    log(
      report.ok
        ? `  OK   ${report.provider}: ${report.issued} issued, ${report.revoked} revoked, ` +
            `${report.rangeCount} range(s), ${report.elapsedMs}ms, attempt ${report.attempts}`
        : `  FAIL ${report.provider}: ${report.error}`,
    );
  }

  if (writeBaseline) {
    const healthy = reports.filter((report) => report.ok);
    if (healthy.length === 0) {
      console.error("\nRefusing to record a baseline: no endpoint answered.");
      return 1;
    }
    // The lowest healthy count, so the baseline is a floor every provider
    // can clear rather than the best one's score.
    const baseline: Baseline = {
      recordedAt: new Date().toISOString().slice(0, 10),
      issued: Math.min(...healthy.map((report) => report.issued)),
      revoked: Math.min(...healthy.map((report) => report.revoked)),
    };
    writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
    log(`\nBaseline written: ${baseline.issued} issued, ${baseline.revoked} revoked.`);
    return 0;
  }

  const baseline = readBaseline();
  if (!baseline) {
    console.error(
      "\nNo baseline recorded. Run with --write-baseline while the demo is healthy.",
    );
    return 1;
  }

  // The first endpoint is the one the browser actually uses; the rest are
  // fallbacks. A degraded fallback is worth reporting but is not an outage.
  const [primary, ...fallbacks] = reports;
  const failures: string[] = [];

  if (!primary.ok) {
    failures.push(`${primary.provider} (primary) did not answer: ${primary.error}`);
  } else if (primary.issued < baseline.issued) {
    failures.push(
      `${primary.provider} (primary) served ${primary.issued} issued events, ` +
        `below the baseline of ${baseline.issued}. An endpoint that has pruned ` +
        `history answers with an empty list and HTTP 200.`,
    );
  }

  // Fallbacks are reported, never escalated. PublicNode has pruned the
  // deployment block and cannot serve log history at all -- that is a known,
  // accepted state, documented in rpc.ts, and it is why Tenderly is pinned
  // first. Failing the run on it would mean an alarm that is permanently on,
  // which is the fastest way to teach everyone to ignore the alarm.
  const warnings = fallbacks
    .filter((report) => !report.ok || report.issued < baseline.issued)
    .map(
      (report) =>
        `${report.provider} (fallback) cannot serve the history: ` +
        `${report.error ?? `${report.issued} issued, below ${baseline.issued}`}`,
    );

  const summary = {
    checkedAt: new Date().toISOString(),
    baseline,
    contract: deployment.address,
    fromBlock: deployment.fromBlock.toString(),
    healthy: failures.length === 0,
    failures,
    warnings,
    endpoints: reports,
  };

  if (jsonOnly) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    for (const warning of warnings) console.log(`\n  WARN ${warning}`);
    if (failures.length > 0) {
      console.log("\nFAILED:");
      for (const failure of failures) console.log(`  - ${failure}`);
    } else {
      console.log("\nHealthy.");
    }
  }

  // Written for the workflow to read without re-running the probe.
  writeFileSync(
    join(HERE, "probe-report.json"),
    `${JSON.stringify(summary, null, 2)}\n`,
  );

  return failures.length === 0 ? 0 : 1;
}

process.exitCode = await main();

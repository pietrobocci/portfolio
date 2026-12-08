// Shared machinery for probing one public RPC endpoint.
//
// Both halves of the RPC health loop import this: the scheduled probe, which
// asks "is the pinned endpoint still serving the history", and the repair,
// which asks the same question of every candidate endpoint in turn.
//
// They must not have their own copies. The whole reason
// src/features/batch-certify/lib/scanHistory.ts exists is that a check
// running its own copy of the scan is checking the copy, not the demo; the
// same argument applies one level up, between the probe and the repair.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";

import { contractAbi } from "../src/features/batch-certify/abi";
import {
  scanEvents,
  type HistoryReader,
} from "../src/features/batch-certify/lib/scanHistory";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Where the known-good event counts are recorded. */
export const BASELINE_PATH = join(HERE, "rpc-baseline.json");

/** Attempts per endpoint before it is called broken, when probing the pinned set. */
export const MAX_ATTEMPTS = 3;
/** Delay before the first retry, in milliseconds; doubles each attempt. */
export const BACKOFF_MS = 4_000;
/** Budget for ONE request, in milliseconds. */
export const REQUEST_TIMEOUT_MS = 30_000;
/**
 * Budget for a whole scan, in milliseconds.
 *
 * Separate from the per-request timeout, and the distinction matters: one
 * scan is a head read plus two log reads per block range, so a per-request
 * timeout multiplies. An endpoint that accepts the connection and then
 * stalls on every chunk would otherwise outlive the job that is waiting to
 * report that nothing works.
 */
export const SCAN_DEADLINE_MS = 90_000;

/** Counts recorded by a known-good run. */
export type Baseline = {
  recordedAt: string;
  /** Lowest event counts every provider must still be able to serve. */
  issued: number;
  revoked: number;
};

/** One endpoint, as pinned in the app or offered as a replacement. */
export type Endpoint = {
  provider: string;
  url: string;
};

/** What one endpoint did when probed. */
export type EndpointReport = {
  provider: string;
  url: string;
  ok: boolean;
  /**
   * Whether the endpoint answered a plain read at all.
   *
   * `ok` is false for two situations that need different treatment. An
   * endpoint can answer `eth_blockNumber` happily and still refuse log
   * history, which is PublicNode's state and the reason it stays pinned as a
   * fallback: the rest of the demo reads contract storage through it. An
   * endpoint whose host does not resolve answers nothing, and keeping it as a
   * fallback only means every page load waits on it first.
   *
   * The first fire drill made the difference concrete: the repair promoted a
   * working endpoint and left a dead one in the list behind it.
   */
  reachable: boolean;
  issued: number;
  revoked: number;
  rangeCount: number;
  attempts: number;
  elapsedMs: number;
  /** Failure text, truncated: it is third-party output, not ours. */
  error?: string;
};

/** How hard to try one endpoint. */
export type ProbeBudget = {
  /** Tries before the endpoint is called broken. */
  maxAttempts?: number;
  /** Budget for one request, in milliseconds. */
  requestTimeoutMs?: number;
  /** Budget for one whole scan, in milliseconds. */
  scanDeadlineMs?: number;
  /** Delay before the first retry, in milliseconds; doubles each attempt. */
  backoffMs?: number;
};

/**
 * Fails the work if it has not finished within the deadline.
 *
 * A per-request timeout is not a budget for a scan: one scan is a head read
 * plus two log reads per block range, so an endpoint that stalls on every
 * chunk burns the per-request timeout once per chunk. The sweep has to be
 * able to conclude "nothing works" inside a CI job, which it cannot do if a
 * single bad endpoint can hold it for minutes.
 *
 * The losing promise is not cancelled -- viem offers no way to -- but each of
 * its requests still carries its own timeout, so it settles and is dropped.
 *
 * @param work The operation to bound.
 * @param ms Deadline, in milliseconds.
 * @param label What is being waited on, for the error message.
 * @returns The work, if it finished in time.
 * @throws Error The deadline passed first.
 */
export async function withDeadline<T>(
  work: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} did not finish within ${ms}ms`)),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Shortens third-party error text to a single bounded line.
 *
 * The output is published in a public CI log and pasted into pull request and
 * issue bodies, so an endpoint must not be able to inject a wall of text, or
 * instructions, into either.
 *
 * @param cause Whatever was thrown.
 * @returns One line, at most 300 characters.
 */
export function briefError(cause: unknown): string {
  const text = cause instanceof Error ? cause.message : String(cause);
  return text.replace(/\s+/g, " ").slice(0, 300);
}

/**
 * Chain access for one endpoint, in the shape the shared scan expects.
 *
 * @param url Endpoint to read through.
 * @param address Contract whose events are read.
 * @param timeoutMs Per-request budget, in milliseconds.
 * @returns A reader over that endpoint.
 */
export function readerFor(
  url: string,
  address: `0x${string}`,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): HistoryReader {
  const client = createPublicClient({
    chain: sepolia,
    transport: http(url, { timeout: timeoutMs, retryCount: 0 }),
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
 * Retries exist because CI runners share outbound IP addresses with every
 * other job on the platform: a single HTTP 429 says more about the neighbours
 * than about the endpoint. A provider is only reported broken after it has
 * failed every allowed attempt with growing gaps between tries.
 *
 * @param endpoint Provider name and URL.
 * @param address Contract whose events are read.
 * @param fromBlock Deployment block; the scan never starts at genesis.
 * @param budget How hard to try. The repair sweep passes a tighter one than
 *   the probe does, because it may have nine endpoints to get through
 *   inside one job timeout.
 * @returns What the endpoint served, or why it could not be reached.
 */
export async function probeEndpoint(
  endpoint: Endpoint,
  address: `0x${string}`,
  fromBlock: bigint,
  budget: ProbeBudget = {},
): Promise<EndpointReport> {
  const maxAttempts = budget.maxAttempts ?? MAX_ATTEMPTS;
  const requestTimeoutMs = budget.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const scanDeadlineMs = budget.scanDeadlineMs ?? SCAN_DEADLINE_MS;
  const backoffMs = budget.backoffMs ?? BACKOFF_MS;

  const started = Date.now();
  const reader = readerFor(endpoint.url, address, requestTimeoutMs);
  let lastError = "";
  let reachable = false;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      // A plain read first, so a failure can be told apart afterwards: an
      // endpoint that answers this but not eth_getLogs is still useful to the
      // rest of the demo, and one that answers nothing is not. It costs one
      // eth_blockNumber, and the scan makes the same call again -- worth it
      // for a distinction the repair needs and cannot recover later.
      await withDeadline(
        reader.getBlockNumber(),
        requestTimeoutMs,
        `head read from ${endpoint.provider}`,
      );
      reachable = true;

      const scan = await withDeadline(
        scanEvents(reader, fromBlock),
        scanDeadlineMs,
        `scan through ${endpoint.provider}`,
      );
      return {
        provider: endpoint.provider,
        url: endpoint.url,
        ok: true,
        reachable: true,
        issued: scan.issued.length,
        revoked: scan.revoked.length,
        rangeCount: scan.rangeCount,
        attempts: attempt,
        elapsedMs: Date.now() - started,
      };
    } catch (cause) {
      lastError = briefError(cause);
      if (attempt < maxAttempts) await sleep(backoffMs * 2 ** (attempt - 1));
    }
  }

  return {
    provider: endpoint.provider,
    url: endpoint.url,
    ok: false,
    reachable,
    issued: 0,
    revoked: 0,
    rangeCount: 0,
    attempts: maxAttempts,
    elapsedMs: Date.now() - started,
    error: lastError,
  };
}

/**
 * Reads the recorded baseline, if there is one.
 *
 * @returns The baseline, or undefined when it has never been recorded.
 */
export function readBaseline(): Baseline | undefined {
  try {
    return JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Baseline;
  } catch {
    return undefined;
  }
}

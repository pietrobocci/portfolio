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
/** Per-endpoint budget for the whole scan, in milliseconds. */
export const TIMEOUT_MS = 90_000;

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
  /** Per-request budget, in milliseconds. */
  timeoutMs?: number;
  /** Delay before the first retry, in milliseconds; doubles each attempt. */
  backoffMs?: number;
};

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
  timeoutMs: number = TIMEOUT_MS,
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
 *   the probe does, because it may have a dozen endpoints to get through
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
  const timeoutMs = budget.timeoutMs ?? TIMEOUT_MS;
  const backoffMs = budget.backoffMs ?? BACKOFF_MS;

  const started = Date.now();
  let lastError = "";

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const scan = await scanEvents(
        readerFor(endpoint.url, address, timeoutMs),
        fromBlock,
      );
      return {
        provider: endpoint.provider,
        url: endpoint.url,
        ok: true,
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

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
  type CertificateEvent,
  type HistoryReader,
} from "../src/features/batch-certify/lib/scanHistory";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Where the known-good counts and the anchor event are recorded. */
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

/**
 * The oldest issue event that exists, named rather than counted.
 *
 * A count ages: once a third certificate is issued, "at least two" stops
 * meaning "all of them", and the floor only rises again when someone
 * remembers to re-record it. A named event does not age, because the first
 * event stays the first forever.
 *
 * It is also the right thing to ask about. A provider that has dropped old
 * log history serves a window that starts somewhere and runs to the head, so
 * the question "do you still have the deepest event?" is the question
 * "does your window still begin before my history does?".
 */
export type Anchor = {
  /** The indexed batch key, which is the event's identity on chain. */
  batchKey: string;
  /** The human-readable batch id, for messages only. */
  batchId: string;
  /** Block that emitted it. JSON has no bigint, so this is a number. */
  block: number;
};

/** What a known-good run recorded, and every later run is measured against. */
export type Baseline = {
  recordedAt: string;
  /** Lowest event counts every provider must still be able to serve. */
  issued: number;
  revoked: number;
  /**
   * The oldest issue event, if one has been recorded.
   *
   * Optional only so a baseline written before this existed still parses;
   * without it the check falls back to counts alone and says so.
   */
  anchor?: Anchor;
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
  /**
   * Batch keys of the issue events this endpoint served.
   *
   * Carried so the anchor check is a pure comparison against the baseline,
   * made in one place, rather than something each caller has to re-derive.
   * Two events today; the demo is not going to grow this into a problem.
   */
  batchKeys: readonly string[];
  /** The oldest issue event this endpoint served, if it served any. */
  oldest?: Anchor;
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
 * The earliest issue event of a scan, as an anchor.
 *
 * The scan walks block ranges in ascending order, so the first element is
 * already the oldest; this does not rely on that and takes the lowest block,
 * because a silent reordering upstream would otherwise record the wrong event
 * as the deepest one and quietly blind the check.
 *
 * @param issued Issue events from one scan.
 * @returns The oldest, or undefined when the scan found none.
 */
export function oldestOf(
  issued: readonly CertificateEvent[],
): Anchor | undefined {
  let oldest: CertificateEvent | undefined;
  for (const log of issued) {
    if (!oldest || log.blockNumber < oldest.blockNumber) oldest = log;
  }
  if (!oldest) return undefined;
  return {
    batchKey: oldest.args.batchKey ?? "",
    batchId: oldest.args.batchId ?? "",
    block: Number(oldest.blockNumber),
  };
}

/**
 * Why an endpoint falls short of the baseline, or nothing if it clears it.
 *
 * The single rule, deliberately. Before this existed the probe checked the
 * pinned endpoint one way, warned about fallbacks a second way, and the
 * repair accepted a replacement a third way -- three copies that had already
 * drifted apart, the repair being stricter than the probe for no stated
 * reason. The second fire drill found exactly this class of bug one level up,
 * in a pull request body that advertised a check the workflow no longer ran.
 *
 * The order of the tests is the order of severity: answered nothing, lost the
 * deepest event, short on events.
 *
 * @param report What the endpoint served.
 * @param baseline What a known-good run recorded.
 * @returns One line naming the shortfall, or undefined when there is none.
 */
export function baselineShortfall(
  report: EndpointReport,
  baseline: Baseline,
): string | undefined {
  if (!report.ok) return report.error || "did not answer";

  if (baseline.anchor && !report.batchKeys.includes(baseline.anchor.batchKey)) {
    return (
      `did not serve the oldest certificate (${baseline.anchor.batchId} at ` +
      `block ${baseline.anchor.block}), so its log history begins too late`
    );
  }

  if (report.issued < baseline.issued) {
    return (
      `served ${report.issued} issued events, below the baseline of ` +
      `${baseline.issued}. An endpoint that has pruned history answers with ` +
      `an empty list and HTTP 200`
    );
  }

  if (report.revoked < baseline.revoked) {
    return (
      `served ${report.revoked} revocations, below the baseline of ` +
      `${baseline.revoked}`
    );
  }

  return undefined;
}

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
        batchKeys: scan.issued.map((log) => log.args.batchKey ?? ""),
        oldest: oldestOf(scan.issued),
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
    batchKeys: [],
    rangeCount: 0,
    attempts: maxAttempts,
    elapsedMs: Date.now() - started,
    error: lastError,
  };
}

/** Either the baseline to record, or why recording was refused. */
export type BaselineWrite =
  | { baseline: Baseline; refusals?: undefined }
  | { baseline?: undefined; refusals: string[] };

/**
 * Decides what a `--write-baseline` run should record.
 *
 * Pure, and separate from the command that writes the file, because this is
 * the one value in the loop that does not come from a provider -- and so the
 * one value a provider must never be able to talk down. The counts are a
 * floor, the anchor is an identity, and both only ever move up or stay put
 * unless a human passes `--force`.
 *
 * The anchor is taken from the deepest event any healthy endpoint could see,
 * not from one endpoint's view: recording it from a provider whose window
 * already starts late would write down the second event as if it were the
 * first, and every later check would be blind to the loss of the real first.
 *
 * @param previous The baseline on disk, if any.
 * @param healthy Reports from endpoints that answered; callers filter.
 * @param today Date to stamp, as `YYYY-MM-DD`.
 * @param force Allow a weaker baseline than the one on disk.
 * @returns The baseline to write, or the reasons it was refused.
 */
export function baselineToWrite(
  previous: Baseline | undefined,
  healthy: readonly EndpointReport[],
  today: string,
  force = false,
): BaselineWrite {
  if (healthy.length === 0) {
    return { refusals: ["no endpoint answered"] };
  }

  const issued = Math.min(...healthy.map((report) => report.issued));
  const revoked = Math.min(...healthy.map((report) => report.revoked));
  const seen = healthy
    .map((report) => report.oldest)
    .filter((anchor): anchor is Anchor => !!anchor)
    .sort((a, b) => a.block - b.block);

  if (previous && !force) {
    const refusals: string[] = [];
    if (issued < previous.issued) {
      refusals.push(`issued would drop from ${previous.issued} to ${issued}`);
    }
    if (revoked < previous.revoked) {
      refusals.push(`revoked would drop from ${previous.revoked} to ${revoked}`);
    }
    if (
      previous.anchor &&
      seen.length > 0 &&
      seen[0].batchKey !== previous.anchor.batchKey
    ) {
      refusals.push(
        `the oldest event on offer (${seen[0].batchId}) is not the recorded ` +
          `anchor (${previous.anchor.batchId})`,
      );
    }
    if (refusals.length > 0) return { refusals };
  }

  // Keeping the recorded anchor is the default even when nothing is wrong:
  // the first event cannot change, so a different one showing up here means
  // this run is seeing less than the run that recorded it.
  const anchor = force ? (seen[0] ?? previous?.anchor) : (previous?.anchor ?? seen[0]);

  return {
    baseline: {
      recordedAt: today,
      issued,
      revoked,
      ...(anchor ? { anchor } : {}),
    },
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

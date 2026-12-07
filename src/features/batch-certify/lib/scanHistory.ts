// Reads the whole certificate history from contract events.
//
// This file is the single code path the demo page and the scheduled health
// probe both run. That is the point of it existing: before the split, the
// scan lived inside the React component, so anything that checked it was
// checking a copy of the logic rather than the logic itself. A monitor that
// passes while the page is broken is worse than no monitor.
//
// The reader is injected rather than a viem client being imported here, for
// two reasons: the browser gets its client from wagmi while the probe builds
// its own, and a plain object is trivial to fake in a test.

import { blockRanges, type BlockRange } from "./blockRanges";

/**
 * Blocks covered by one eth_getLogs call.
 *
 * Public endpoints cap the span, and the deployed range grows by ~7,200
 * blocks a day, so the scan is chunked. The pinned endpoint accepts spans of
 * several hundred thousand blocks, which keeps the whole history down to two
 * or three requests. Request count matters as much as the cap: firing thirty
 * chunks at once earned a wall of HTTP 429 from the same endpoint.
 */
export const LOG_CHUNK_SIZE = 200_000n;

/** The two events the history is built from. */
export type CertificateEventName = "CertificateIssued" | "CertificateRevoked";

/** The subset of an event log this module reads. */
export type CertificateEvent = {
  blockNumber: bigint;
  args: {
    batchKey?: `0x${string}`;
    batchId?: string;
    docHash?: `0x${string}`;
    result?: number | bigint;
    issuer?: `0x${string}`;
    reason?: string;
  };
};

/** One row of the rendered history, newest first. */
export type HistoryRow = {
  batchId: string;
  docHash: `0x${string}`;
  result: number;
  issuer: `0x${string}`;
  issuedAt: bigint;
  revoked: boolean;
  revokeReason?: string;
};

/**
 * The chain access the scan needs, and nothing more.
 *
 * Implemented over a wagmi client in the browser and over a standalone viem
 * client in the probe.
 */
export type HistoryReader = {
  /** Current chain head. */
  getBlockNumber: () => Promise<bigint>;
  /** Events of one name within one block range, inclusive. */
  getEvents: (
    eventName: CertificateEventName,
    range: BlockRange,
  ) => Promise<readonly CertificateEvent[]>;
  /** Unix timestamp, in seconds, of a block. */
  getBlockTimestamp: (blockNumber: bigint) => Promise<bigint>;
};

/** What the scan found, raw, before it is turned into rows. */
export type ScanResult = {
  /** Chain head the scan ran against. */
  head: bigint;
  /** How many block ranges the scan was split into. */
  rangeCount: number;
  issued: readonly CertificateEvent[];
  revoked: readonly CertificateEvent[];
};

/**
 * Walks the deployed block range and collects both event types.
 *
 * Calls are sequential on purpose. A public endpoint rate-limits by requests
 * per second, not per hour: a burst of parallel chunks is the one shape
 * guaranteed to trip it, and a handful of sequential calls costs a few
 * hundred milliseconds.
 *
 * @param reader Chain access.
 * @param fromBlock Deployment block; the scan never starts at genesis.
 * @param chunkSize Blocks per request; defaults to {@link LOG_CHUNK_SIZE}.
 * @returns The events found and how the scan was shaped.
 */
export async function scanEvents(
  reader: HistoryReader,
  fromBlock: bigint,
  chunkSize: bigint = LOG_CHUNK_SIZE,
): Promise<ScanResult> {
  const head = await reader.getBlockNumber();
  const ranges = blockRanges(fromBlock, head, chunkSize);

  const issued: CertificateEvent[] = [];
  const revoked: CertificateEvent[] = [];
  for (const range of ranges) {
    issued.push(...(await reader.getEvents("CertificateIssued", range)));
    revoked.push(...(await reader.getEvents("CertificateRevoked", range)));
  }

  return { head, rangeCount: ranges.length, issued, revoked };
}

/**
 * Joins revocations onto issues and attaches block timestamps.
 *
 * Events carry no timestamp — the block does — so each block that issued
 * something is fetched once. Those lookups stay sequential for the same
 * reason the range scan does.
 *
 * @param reader Chain access, for the block timestamps.
 * @param scan Output of {@link scanEvents}.
 * @returns Rows, newest first.
 */
export async function toRows(
  reader: HistoryReader,
  scan: ScanResult,
): Promise<HistoryRow[]> {
  const revokeByKey = new Map(
    scan.revoked.map((log) => [log.args.batchKey, log.args.reason ?? ""]),
  );

  const uniqueBlocks = [...new Set(scan.issued.map((log) => log.blockNumber))];
  const timeByBlock = new Map<bigint, bigint>();
  for (const blockNumber of uniqueBlocks) {
    timeByBlock.set(blockNumber, await reader.getBlockTimestamp(blockNumber));
  }

  return scan.issued
    .map((log) => ({
      batchId: log.args.batchId ?? "",
      docHash: log.args.docHash ?? ("0x" as `0x${string}`),
      result: Number(log.args.result ?? 0),
      issuer: log.args.issuer ?? ("0x" as `0x${string}`),
      issuedAt: timeByBlock.get(log.blockNumber) ?? 0n,
      revoked: revokeByKey.has(log.args.batchKey),
      revokeReason: revokeByKey.get(log.args.batchKey),
    }))
    .reverse(); // newest first
}

/**
 * Full history, exactly as the demo page renders it.
 *
 * @param reader Chain access.
 * @param fromBlock Deployment block.
 * @param chunkSize Blocks per request; defaults to {@link LOG_CHUNK_SIZE}.
 * @returns Rows, newest first.
 */
export async function readHistory(
  reader: HistoryReader,
  fromBlock: bigint,
  chunkSize: bigint = LOG_CHUNK_SIZE,
): Promise<HistoryRow[]> {
  return toRows(reader, await scanEvents(reader, fromBlock, chunkSize));
}

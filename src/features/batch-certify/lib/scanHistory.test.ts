// Tests for the shared history scan.
//
// Two groups:
//   - shape: chunking, sequencing, and the revocation join;
//   - incidents: the failures this demo actually hit in production, replayed
//     against fake endpoints so they stay caught without waiting for a
//     public RPC to break again.
//
// The incident fixtures are the self-check's oracle. A monitor is only worth
// trusting if the thing it watches for is reproducible on demand.

import { describe, expect, it } from "vitest";

import type { BlockRange } from "./blockRanges";
import {
  LOG_CHUNK_SIZE,
  readHistory,
  scanEvents,
  type CertificateEvent,
  type CertificateEventName,
  type HistoryReader,
} from "./scanHistory";

const ISSUER = "0x1111111111111111111111111111111111111111" as const;
const KEY_A = "0xaaaa" as `0x${string}`;
const KEY_B = "0xbbbb" as `0x${string}`;

type Call = { eventName: CertificateEventName; range: BlockRange };

/** A reader backed by in-memory logs, recording the calls made to it. */
function fakeReader(options: {
  head: bigint;
  issued?: CertificateEvent[];
  revoked?: CertificateEvent[];
  calls?: Call[];
}): HistoryReader {
  const { head, issued = [], revoked = [], calls } = options;
  const inRange = (log: CertificateEvent, range: BlockRange) =>
    log.blockNumber >= range.fromBlock && log.blockNumber <= range.toBlock;

  return {
    getBlockNumber: async () => head,
    getEvents: async (eventName, range) => {
      calls?.push({ eventName, range });
      const source = eventName === "CertificateIssued" ? issued : revoked;
      return source.filter((log) => inRange(log, range));
    },
    // Deterministic, and distinct per block, so a row's timestamp proves
    // which block it was read from.
    getBlockTimestamp: async (blockNumber) => blockNumber * 10n,
  };
}

function issuedLog(blockNumber: bigint, batchId: string, batchKey: `0x${string}`) {
  return {
    blockNumber,
    args: {
      batchKey,
      batchId,
      docHash: "0xdead" as `0x${string}`,
      result: 0,
      issuer: ISSUER,
    },
  };
}

describe("scanEvents", () => {
  it("splits the deployed range into chunks the endpoint will accept", async () => {
    const calls: Call[] = [];
    // Two chunks' worth of blocks, plus one, so the tail range is partial.
    const head = 1_000n + LOG_CHUNK_SIZE * 2n;
    const reader = fakeReader({ head, calls });

    const scan = await scanEvents(reader, 1_000n);

    expect(scan.rangeCount).toBe(3);
    expect(scan.head).toBe(head);
    // No call may exceed the chunk size, whatever the chain head is.
    for (const call of calls) {
      expect(call.range.toBlock - call.range.fromBlock).toBeLessThan(
        LOG_CHUNK_SIZE,
      );
    }
  });

  it("covers the whole range without gaps or overlaps", async () => {
    const calls: Call[] = [];
    const reader = fakeReader({ head: 450_000n, calls });

    await scanEvents(reader, 100_000n);

    const issuedCalls = calls.filter(
      (call) => call.eventName === "CertificateIssued",
    );
    expect(issuedCalls[0].range.fromBlock).toBe(100_000n);
    expect(issuedCalls.at(-1)?.range.toBlock).toBe(450_000n);
    for (let i = 1; i < issuedCalls.length; i += 1) {
      expect(issuedCalls[i].range.fromBlock).toBe(
        issuedCalls[i - 1].range.toBlock + 1n,
      );
    }
  });

  it("never scans from genesis", async () => {
    const calls: Call[] = [];
    const reader = fakeReader({ head: 11_900_000n, calls });

    await scanEvents(reader, 11_674_803n);

    expect(calls.every((call) => call.range.fromBlock >= 11_674_803n)).toBe(true);
  });
});

describe("readHistory", () => {
  it("marks a batch revoked and carries the reason", async () => {
    const reader = fakeReader({
      head: 2_000n,
      issued: [issuedLog(1_100n, "B-001", KEY_A), issuedLog(1_200n, "B-002", KEY_B)],
      revoked: [
        { blockNumber: 1_300n, args: { batchKey: KEY_B, reason: "OOS result" } },
      ],
    });

    const rows = await readHistory(reader, 1_000n);

    // Newest first.
    expect(rows.map((row) => row.batchId)).toEqual(["B-002", "B-001"]);
    expect(rows[0]).toMatchObject({ revoked: true, revokeReason: "OOS result" });
    expect(rows[1].revoked).toBe(false);
  });

  it("reads each issuing block's timestamp exactly once", async () => {
    const seen: bigint[] = [];
    const base = fakeReader({
      head: 2_000n,
      issued: [
        issuedLog(1_100n, "B-001", KEY_A),
        issuedLog(1_100n, "B-002", KEY_B),
      ],
    });
    const reader: HistoryReader = {
      ...base,
      getBlockTimestamp: async (blockNumber) => {
        seen.push(blockNumber);
        return base.getBlockTimestamp(blockNumber);
      },
    };

    const rows = await readHistory(reader, 1_000n);

    expect(seen).toEqual([1_100n]);
    expect(rows.every((row) => row.issuedAt === 11_000n)).toBe(true);
  });
});

describe("production incidents, replayed", () => {
  // 2026-11: PublicNode was the pinned endpoint. Once the deployment block
  // fell out of its retention window it stopped answering log queries, and
  // the history panel went blank in production.
  it("surfaces a pruned-history endpoint as a failure, not as an empty list", async () => {
    const reader: HistoryReader = {
      getBlockNumber: async () => 11_900_000n,
      getEvents: async () => {
        throw new Error(
          "missing trie node / pruned history unavailable, request beyond retention window",
        );
      },
      getBlockTimestamp: async () => 0n,
    };

    await expect(readHistory(reader, 11_674_803n)).rejects.toThrow(
      /pruned history/i,
    );
  });

  // 2026-11, same week: the first fix scanned in 9,000-block chunks fired in
  // parallel, which meant ~32 simultaneous requests to one public endpoint.
  // It answered with HTTP 429. The fix was sequential calls in far larger
  // chunks; this test pins the request count that made it safe.
  it("keeps the whole deployed history inside a handful of requests", async () => {
    const calls: Call[] = [];
    // Roughly the deployed span at the time of writing.
    const reader = fakeReader({ head: 11_990_000n, calls });

    const scan = await scanEvents(reader, 11_674_803n);

    expect(scan.rangeCount).toBeLessThanOrEqual(4);
    expect(calls.length).toBeLessThanOrEqual(8);
  });

  it("issues the ranges one at a time, never as a burst", async () => {
    let inFlight = 0;
    let peak = 0;
    const base = fakeReader({ head: 11_990_000n });
    const reader: HistoryReader = {
      ...base,
      getEvents: async (eventName, range) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        // Yield, so any parallelism in the caller would show up here.
        await Promise.resolve();
        inFlight -= 1;
        return base.getEvents(eventName, range);
      },
    };

    await scanEvents(reader, 11_674_803n);

    expect(peak).toBe(1);
  });

  // Synthetic, not an outage we suffered: 1rpc.io was rejected during the
  // endpoint survey because it caps eth_getLogs at 50 blocks. Kept as a
  // guard so a future endpoint swap cannot silently reintroduce a cap the
  // scan would hammer.
  it("fails loudly against an endpoint with a tiny range cap", async () => {
    const reader: HistoryReader = {
      getBlockNumber: async () => 11_900_000n,
      getEvents: async (_eventName, range) => {
        if (range.toBlock - range.fromBlock >= 50n) {
          throw new Error("Request exceeds defined limit: 50 blocks");
        }
        return [];
      },
      getBlockTimestamp: async () => 0n,
    };

    await expect(readHistory(reader, 11_674_803n)).rejects.toThrow(
      /exceeds defined limit/i,
    );
  });
});

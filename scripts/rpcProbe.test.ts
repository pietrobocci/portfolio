// Tests for the deadline that bounds one endpoint scan.
//
// Worth its own test because the bug it fixes is invisible in a green run: a
// per-request timeout is not a budget for a scan, and an endpoint that stalls
// on every chunk multiplies it until the CI job is killed -- which is exactly
// the run that was supposed to report that nothing works.

import { describe, expect, it } from "vitest";

import {
  baselineToWrite,
  oldestOf,
  withDeadline,
  type Baseline,
  type EndpointReport,
} from "./rpcProbe";

describe("withDeadline", () => {
  it("returns the value when the work finishes in time", async () => {
    await expect(withDeadline(Promise.resolve(42), 1_000, "work")).resolves.toBe(42);
  });

  it("fails a promise that never settles, naming what it was waiting on", async () => {
    const never = new Promise<number>(() => {});
    await expect(withDeadline(never, 20, "scan through Example")).rejects.toThrow(
      /scan through Example did not finish within 20ms/,
    );
  });

  it("lets the work's own failure through rather than masking it", async () => {
    const failed = Promise.reject(new Error("pruned history unavailable"));
    await expect(withDeadline(failed, 1_000, "work")).rejects.toThrow(
      /pruned history/,
    );
  });
});

// The anchor: what the baseline records about the oldest event, and the
// guards that stop a pruned endpoint from talking that record down.

describe("oldestOf", () => {
  const event = (block: bigint, batchId: string) => ({
    blockNumber: block,
    args: { batchKey: `0x${batchId}` as `0x${string}`, batchId },
  });

  it("finds nothing in a scan that served no issues", () => {
    expect(oldestOf([])).toBeUndefined();
  });

  // Not "the first element". The scan walks ranges in ascending order today,
  // and an anchor recorded from the wrong event would blind the check for
  // good, so this does not depend on that staying true.
  it("takes the lowest block, not the first element", () => {
    const anchor = oldestOf([
      event(200n, "LOT-B"),
      event(100n, "LOT-A"),
      event(300n, "LOT-C"),
    ]);
    expect(anchor).toEqual({ batchKey: "0xLOT-A", batchId: "LOT-A", block: 100 });
  });
});

describe("baselineToWrite", () => {
  const recorded: Baseline = {
    recordedAt: "2026-12-07",
    issued: 2,
    revoked: 0,
    anchor: { batchKey: "0xfirst", batchId: "LOT-A", block: 100 },
  };

  const healthy = (
    issued: number,
    oldest?: { batchKey: string; batchId: string; block: number },
  ): EndpointReport => ({
    provider: "Example",
    url: "https://example.invalid",
    ok: true,
    reachable: true,
    issued,
    revoked: 0,
    batchKeys: [],
    oldest,
    rangeCount: 1,
    attempts: 1,
    elapsedMs: 1,
  });

  it("records counts and an anchor on a first run", () => {
    const written = baselineToWrite(
      undefined,
      [healthy(2, { batchKey: "0xfirst", batchId: "LOT-A", block: 100 })],
      "2026-12-09",
    );
    expect(written.baseline).toEqual({
      recordedAt: "2026-12-09",
      issued: 2,
      revoked: 0,
      anchor: { batchKey: "0xfirst", batchId: "LOT-A", block: 100 },
    });
  });

  it("refuses to record nothing at all when no endpoint answered", () => {
    expect(baselineToWrite(recorded, [], "2026-12-09").refusals).toEqual([
      "no endpoint answered",
    ]);
  });

  // The footgun this exists for: running --write-baseline on a day when the
  // only endpoint that answers has pruned the history would otherwise record
  // a floor of zero, and the alarm could never fire again.
  it("refuses to lower the count", () => {
    const written = baselineToWrite(recorded, [healthy(0)], "2026-12-09");
    expect(written.baseline).toBeUndefined();
    expect(written.refusals?.join(" ")).toMatch(/issued would drop from 2 to 0/);
  });

  it("refuses to move the anchor to a different event", () => {
    const written = baselineToWrite(
      recorded,
      [healthy(2, { batchKey: "0xsecond", batchId: "LOT-B", block: 200 })],
      "2026-12-09",
    );
    expect(written.refusals?.join(" ")).toMatch(/LOT-B.*is not the recorded/);
  });

  it("raises the count happily, which is the everyday case", () => {
    const written = baselineToWrite(
      recorded,
      [healthy(3, { batchKey: "0xfirst", batchId: "LOT-A", block: 100 })],
      "2026-12-09",
    );
    expect(written.baseline?.issued).toBe(3);
    expect(written.baseline?.anchor).toEqual(recorded.anchor);
  });

  it("lets a human force a weaker baseline through", () => {
    const written = baselineToWrite(recorded, [healthy(0)], "2026-12-09", true);
    expect(written.refusals).toBeUndefined();
    expect(written.baseline?.issued).toBe(0);
  });
});

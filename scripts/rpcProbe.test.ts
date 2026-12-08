// Tests for the deadline that bounds one endpoint scan.
//
// Worth its own test because the bug it fixes is invisible in a green run: a
// per-request timeout is not a budget for a scan, and an endpoint that stalls
// on every chunk multiplies it until the CI job is killed -- which is exactly
// the run that was supposed to report that nothing works.

import { describe, expect, it } from "vitest";

import { withDeadline } from "./rpcProbe";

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

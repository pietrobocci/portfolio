// Tests for the decisions the RPC repair makes.
//
// The repair rewrites source files unattended, so the two things worth
// pinning are what it is willing to choose and what it is willing to write.
// Both are pure functions here, so neither test needs the network.

import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { SEPOLIA_RPC_ENDPOINTS } from "../src/features/batch-certify/lib/rpc";
import {
  applyEndpointsRegion,
  bumpLastUpdated,
  chooseWinner,
  clearsBaseline,
  nextEndpointOrder,
  renderEndpointsRegion,
} from "./rpcCandidates";
import { baselineShortfall, type Baseline, type EndpointReport } from "./rpcProbe";

const RPC_PATH = "src/features/batch-certify/lib/rpc.ts";
const PRIVACY_PATH = "src/content/privacy.ts";

/** The two issue events the live demo has, oldest first. */
const FIRST_KEY = "0x1111111111111111111111111111111111111111111111111111111111111111";
const SECOND_KEY = "0x2222222222222222222222222222222222222222222222222222222222222222";
const ALL_KEYS = [FIRST_KEY, SECOND_KEY];

const baseline: Baseline = { recordedAt: "2026-12-07", issued: 2, revoked: 0 };

/** The same baseline, anchored on the oldest event rather than only counted. */
const anchored: Baseline = {
  ...baseline,
  anchor: { batchKey: FIRST_KEY, batchId: "LOT-2026-0001", block: 11_674_803 },
};

function report(overrides: Partial<EndpointReport> = {}): EndpointReport {
  const issued = overrides.issued ?? 2;
  return {
    provider: "Example",
    url: "https://example.invalid",
    ok: true,
    reachable: true,
    issued,
    revoked: 0,
    // Whatever it served, from the oldest -- which is what a healthy endpoint
    // looks like. A pruned one is spelled out by overriding batchKeys.
    batchKeys: ALL_KEYS.slice(0, issued),
    rangeCount: 2,
    attempts: 1,
    elapsedMs: 100,
    ...overrides,
  };
}

describe("what the repair is willing to pin", () => {
  it("accepts an endpoint that exactly meets the floor", () => {
    expect(clearsBaseline(report(), baseline)).toBe(true);
  });

  // The failure the whole loop exists for: HTTP 200, empty array, page says
  // "no certificates issued yet". It must never be mistaken for health.
  it("rejects an endpoint that answered successfully with no history", () => {
    expect(clearsBaseline(report({ issued: 0 }), baseline)).toBe(false);
  });

  it("rejects an endpoint short on revocations even if issues are complete", () => {
    const strict: Baseline = { ...baseline, revoked: 1 };
    expect(clearsBaseline(report({ revoked: 0 }), strict)).toBe(false);
  });

  it("rejects an endpoint that could not be reached", () => {
    expect(clearsBaseline(report({ ok: false, issued: 0 }), baseline)).toBe(false);
  });

  // The hole a count alone leaves, and the reason the anchor exists. Three
  // certificates have been issued; this endpoint's log window begins after
  // the first one, so it serves the second and third. The count clears a
  // floor of two, and the page is still missing its oldest row.
  it("rejects an endpoint whose window starts after the oldest certificate", () => {
    const pruned = report({ issued: 2, batchKeys: [SECOND_KEY, "0x3333"] });
    expect(clearsBaseline(pruned, baseline)).toBe(true); // counting alone
    expect(clearsBaseline(pruned, anchored)).toBe(false); // naming it
  });

  it("accepts an endpoint that still serves the oldest certificate", () => {
    expect(clearsBaseline(report(), anchored)).toBe(true);
  });

  // A baseline recorded before the anchor existed still has to work, or the
  // first run after the upgrade fails for a reason that has nothing to do
  // with the endpoints.
  it("falls back to counts when no anchor was ever recorded", () => {
    expect(clearsBaseline(report(), baseline)).toBe(true);
    expect(clearsBaseline(report({ issued: 1 }), baseline)).toBe(false);
  });

  // One rule, called from two places. The probe reports the shortfall and the
  // repair decides on it; if these two could disagree, an endpoint could pass
  // the scheduled check and still be refused as its own replacement.
  it("gives the repair and the probe the same verdict, with the same words", () => {
    const pruned = report({ issued: 2, batchKeys: [SECOND_KEY, "0x3333"] });
    const shortfall = baselineShortfall(pruned, anchored);
    expect(shortfall).toContain("oldest certificate");
    expect(clearsBaseline(pruned, anchored)).toBe(false);
    expect(baselineShortfall(report(), anchored)).toBeUndefined();
  });

  it("takes the first endpoint that clears the floor, in probe order", () => {
    const winner = chooseWinner(
      [
        report({ provider: "Down", ok: false, issued: 0 }),
        report({ provider: "Pruned", issued: 0 }),
        report({ provider: "Good" }),
        report({ provider: "AlsoGood" }),
      ],
      baseline,
    );
    expect(winner?.provider).toBe("Good");
  });

  it("chooses nothing when every candidate is broken", () => {
    const winner = chooseWinner(
      [report({ ok: false, issued: 0 }), report({ issued: 1 })],
      baseline,
    );
    expect(winner).toBeUndefined();
  });
});

describe("the order it writes", () => {
  const current = [
    { provider: "Old", url: "https://old.invalid" },
    { provider: "Fallback", url: "https://fallback.invalid" },
  ];

  it("puts the winner first and keeps the endpoints already pinned", () => {
    const order = nextEndpointOrder(current, {
      provider: "New",
      url: "https://new.invalid",
    });
    expect(order.map((endpoint) => endpoint.provider)).toEqual([
      "New",
      "Old",
      "Fallback",
    ]);
  });

  it("promotes an existing fallback without duplicating it", () => {
    const order = nextEndpointOrder(current, current[1]);
    expect(order.map((endpoint) => endpoint.url)).toEqual([
      "https://fallback.invalid",
      "https://old.invalid",
    ]);
  });

  // What the first fire drill found. The rule used to be "never remove an
  // endpoint", justified by a fallback still answering plain reads -- which a
  // host that does not resolve does not do. The repair left a dead endpoint
  // in the list, where every page load would have waited on it.
  it("drops a fallback that answered nothing at all", () => {
    const order = nextEndpointOrder(
      [{ provider: "Dead", url: "https://dead.invalid" }, ...current],
      current[0],
      [
        report({ provider: "Dead", url: "https://dead.invalid", ok: false, reachable: false }),
        report({ provider: "Old", url: "https://old.invalid" }),
      ],
    );
    expect(order.map((endpoint) => endpoint.url)).not.toContain("https://dead.invalid");
    expect(order.map((endpoint) => endpoint.url)).toEqual([
      "https://old.invalid",
      "https://fallback.invalid",
    ]);
  });

  // PublicNode's exact situation: it answers eth_blockNumber and refuses log
  // history. The rest of the demo reads contract storage through it.
  it("keeps a fallback that answers but cannot serve the history", () => {
    const order = nextEndpointOrder(current, current[0], [
      report({ provider: "Old", url: "https://old.invalid" }),
      report({
        provider: "Fallback",
        url: "https://fallback.invalid",
        ok: false,
        reachable: true,
        issued: 0,
      }),
    ]);
    expect(order.map((endpoint) => endpoint.url)).toContain("https://fallback.invalid");
  });

  it("keeps an endpoint the sweep never reached, because silence is not evidence", () => {
    // The sweep stops at the first passer, so the second entry was never
    // tried and nothing is known about it.
    const order = nextEndpointOrder(current, current[0], [
      report({ provider: "Old", url: "https://old.invalid" }),
    ]);
    expect(order.map((endpoint) => endpoint.url)).toContain("https://fallback.invalid");
  });
});

describe("the edit it makes to rpc.ts", () => {
  // The guard that matters most. If the markers are ever dropped, or the
  // generated form drifts from the hand-written one, this test fails here
  // instead of the repair opening a pull request full of noise.
  it("rewrites the current endpoints to byte-identical source", () => {
    const source = readFileSync(RPC_PATH, "utf8");
    const region = renderEndpointsRegion([...SEPOLIA_RPC_ENDPOINTS]);
    expect(applyEndpointsRegion(source, region)).toBe(source);
  });

  it("refuses to guess when the markers are missing", () => {
    expect(() => applyEndpointsRegion("export const X = 1;\n", "// <endpoints>\n")).toThrow(
      /exactly one/,
    );
  });

  it("refuses to guess when a marker appears twice", () => {
    const source = "// <endpoints>\n// </endpoints>\n// <endpoints>\n// </endpoints>\n";
    expect(() => applyEndpointsRegion(source, "")).toThrow(/exactly one/);
  });

  // core.autocrlf is on by default on Windows and there is no .gitattributes,
  // so this file is LF in CI and CRLF in a fresh checkout here. A rewrite that
  // assumed LF would be green on Linux and produce a mixed-ending file, plus a
  // stray blank line, on the machine it was written on.
  it("keeps the line endings the file already had", () => {
    const lf = readFileSync(RPC_PATH, "utf8").replace(/\r\n/g, "\n");
    const crlf = lf.replace(/\n/g, "\r\n");
    const region = renderEndpointsRegion([...SEPOLIA_RPC_ENDPOINTS]);

    expect(applyEndpointsRegion(lf, region)).toBe(lf);
    expect(applyEndpointsRegion(crlf, region)).toBe(crlf);
    expect(applyEndpointsRegion(crlf, region)).not.toContain("\n\r\n\r\n");
  });

  it("leaves everything outside the region alone", () => {
    const source = readFileSync(RPC_PATH, "utf8");
    const swapped = applyEndpointsRegion(
      source,
      renderEndpointsRegion([{ provider: "New", url: "https://new.invalid" }]),
    );
    expect(swapped).toContain("export const SEPOLIA_RPC_URL");
    expect(swapped).toContain("the privacy policy names the third parties");
    expect(swapped).not.toContain("publicnode.com");
  });
});

describe("the edit it makes to privacy.ts", () => {
  // Swapping an endpoint sends a visitor's IP address to a new third party.
  // The policy lists the providers in pinned order, so its date has to move
  // with the array -- that is the part a human is asked to approve.
  it("moves the single lastUpdated date and nothing else", () => {
    const source = readFileSync(PRIVACY_PATH, "utf8");
    const bumped = bumpLastUpdated(source, "2099-01-02");
    expect(bumped).toContain('lastUpdated: "2099-01-02"');
    expect(bumped.split("\n").length).toBe(source.split("\n").length);
  });

  it("refuses a file with no date to move", () => {
    expect(() => bumpLastUpdated("export const x = 1;\n", "2099-01-02")).toThrow(
      /exactly one/,
    );
  });
});

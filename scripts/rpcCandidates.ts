// The replacement endpoints the repair may choose from, and the pure logic
// that chooses one and rewrites the source.
//
// Everything here is a pure function over strings and plain objects, so the
// decisions the repair makes are unit-tested without touching the network or
// the filesystem. The network half lives in repair-rpc.mts.

import type { Baseline, Endpoint, EndpointReport } from "./rpcProbe";

/**
 * Public Sepolia endpoints the repair may pin in place of a broken one.
 *
 * This is a list of candidates, not a list of known-good endpoints. Every one
 * of them is verified against the live chain before it can be chosen: the
 * repair runs the demo's own scan through it and keeps it only if it serves at
 * least as many events as the recorded baseline. An endpoint that has pruned
 * the deployment block, caps eth_getLogs below the chunk size, or is simply
 * down fails that check and is skipped.
 *
 * Note on what this list is worth: it was assembled by surveying public
 * endpoints by hand, and several entries have never answered successfully
 * from the machine the survey ran on. That is exactly why nothing here is
 * trusted without the live check -- the CI sweep is the real survey.
 */
export const CANDIDATE_ENDPOINTS: readonly Endpoint[] = [
  { provider: "Tenderly", url: "https://gateway.tenderly.co/public/sepolia" },
  { provider: "Tenderly (alternate host)", url: "https://sepolia.gateway.tenderly.co" },
  { provider: "dRPC", url: "https://sepolia.drpc.org" },
  { provider: "Omnia", url: "https://endpoints.omniatech.io/v1/eth/sepolia/public" },
  { provider: "BlastAPI", url: "https://eth-sepolia.public.blastapi.io" },
  { provider: "SubQuery", url: "https://ethereum-sepolia.rpc.subquery.network/public" },
  { provider: "ZAN", url: "https://api.zan.top/eth-sepolia" },
  { provider: "0xRPC", url: "https://0xrpc.io/sep" },
  { provider: "PublicNode", url: "https://ethereum-sepolia-rpc.publicnode.com" },
];

/** Opening marker of the machine-rewritten region of rpc.ts. */
export const REGION_START = "// <endpoints>";
/** Closing marker of the machine-rewritten region of rpc.ts. */
export const REGION_END = "// </endpoints>";

/**
 * Whether an endpoint served at least as much history as the baseline.
 *
 * Both counts are checked. A revocation is a separate event type read through
 * a separate call, so an endpoint can serve one and not the other.
 *
 * @param report What the endpoint served.
 * @param baseline Floor recorded while the demo was known healthy.
 * @returns True when the endpoint is fit to be pinned.
 */
export function clearsBaseline(
  report: EndpointReport,
  baseline: Baseline,
): boolean {
  return (
    report.ok &&
    report.issued >= baseline.issued &&
    report.revoked >= baseline.revoked
  );
}

/**
 * Picks the endpoint to pin first.
 *
 * First passer wins, in the order it was probed. There is no scoring: a
 * faster endpoint that serves the right data is not worth a tie-break rule
 * nobody will ever read, and the probe order already puts the endpoints
 * already named in the privacy policy ahead of new third parties.
 *
 * @param reports Probe results, in the order they were attempted.
 * @param baseline Floor recorded while the demo was known healthy.
 * @returns The winning report, or undefined when nothing cleared the floor.
 */
export function chooseWinner(
  reports: readonly EndpointReport[],
  baseline: Baseline,
): EndpointReport | undefined {
  return reports.find((report) => clearsBaseline(report, baseline));
}

/**
 * Puts the winner first and keeps every endpoint that was already pinned.
 *
 * Nothing is dropped. A fallback that cannot serve log history can still
 * answer the plain reads the rest of the demo makes, and removing it would be
 * a second change for a human to judge on top of the one being proposed.
 *
 * @param current Endpoints as currently pinned, in order.
 * @param winner The endpoint that is to be tried first.
 * @returns The new order, winner first, no duplicates.
 */
export function nextEndpointOrder(
  current: readonly Endpoint[],
  winner: Endpoint,
): Endpoint[] {
  const rest = current.filter((endpoint) => endpoint.url !== winner.url);
  return [{ provider: winner.provider, url: winner.url }, ...rest];
}

/**
 * Renders the endpoint array as the TypeScript source rpc.ts holds.
 *
 * No comments are emitted inside the region on purpose: a comment naming a
 * provider would become false the moment the array is rewritten, and a stale
 * comment is worse than no comment.
 *
 * @param endpoints Endpoints, in the order they are to be tried.
 * @returns Source text, including both markers and a trailing newline.
 */
export function renderEndpointsRegion(endpoints: readonly Endpoint[]): string {
  const entries = endpoints
    .map(
      (endpoint) =>
        `  { provider: ${JSON.stringify(endpoint.provider)}, url: ${JSON.stringify(endpoint.url)} },`,
    )
    .join("\n");

  return [
    REGION_START,
    "export const SEPOLIA_RPC_ENDPOINTS = [",
    entries,
    "] as const;",
    REGION_END,
    "",
  ].join("\n");
}

/**
 * Replaces the marked region of rpc.ts, leaving every other line untouched.
 *
 * A marked region rather than a parsed file: the edit has to be small enough
 * that a reviewer can see at a glance that the surrounding prose, the exports
 * and the comments were not touched.
 *
 * @param source Current contents of rpc.ts.
 * @param region Replacement region, from {@link renderEndpointsRegion}.
 * @returns The rewritten source.
 * @throws Error The markers are missing, or out of order, or appear twice.
 */
export function applyEndpointsRegion(source: string, region: string): string {
  const starts = source.split(REGION_START).length - 1;
  const ends = source.split(REGION_END).length - 1;
  if (starts !== 1 || ends !== 1) {
    throw new Error(
      `rpc.ts must hold exactly one ${REGION_START} and one ${REGION_END} ` +
        `(found ${starts} and ${ends}); refusing to guess where the endpoints are.`,
    );
  }

  const from = source.indexOf(REGION_START);
  const to = source.indexOf(REGION_END) + REGION_END.length + 1;
  if (to <= from) {
    throw new Error(`${REGION_END} comes before ${REGION_START} in rpc.ts.`);
  }

  return source.slice(0, from) + region + source.slice(to);
}

/**
 * Moves the privacy policy's `lastUpdated` date.
 *
 * Swapping or reordering an endpoint changes which third party receives a
 * visitor's IP address, and the policy page lists them in pinned order. The
 * date has to move with it, which is the part a human is being asked to
 * approve.
 *
 * @param source Current contents of privacy.ts.
 * @param date Today, as `YYYY-MM-DD`.
 * @returns The rewritten source.
 * @throws Error No single `lastUpdated` field was found.
 */
export function bumpLastUpdated(source: string, date: string): string {
  const field = /lastUpdated:\s*"\d{4}-\d{2}-\d{2}"/g;
  const hits = source.match(field) ?? [];
  if (hits.length !== 1) {
    throw new Error(
      `privacy.ts must hold exactly one lastUpdated date (found ${hits.length}).`,
    );
  }
  return source.replace(field, `lastUpdated: "${date}"`);
}

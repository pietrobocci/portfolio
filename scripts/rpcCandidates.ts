// The replacement endpoints the repair may choose from, and the pure logic
// that chooses one and rewrites the source.
//
// Everything here is a pure function over strings and plain objects, so the
// decisions the repair makes are unit-tested without touching the network or
// the filesystem. The network half lives in repair-rpc.mts.

import {
  baselineShortfall,
  type Baseline,
  type Endpoint,
  type EndpointReport,
} from "./rpcProbe";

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
 * Whether an endpoint is fit to be pinned.
 *
 * Delegates to {@link baselineShortfall} rather than restating the rule. The
 * repair used to carry its own copy, which had drifted into being stricter
 * than the probe's -- so an endpoint could pass the scheduled check and still
 * be rejected as a replacement, with nothing in the code saying why.
 *
 * @param report What the endpoint served.
 * @param baseline Floor recorded while the demo was known healthy.
 * @returns True when the endpoint is fit to be pinned.
 */
export function clearsBaseline(
  report: EndpointReport,
  baseline: Baseline,
): boolean {
  return baselineShortfall(report, baseline) === undefined;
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
 * Puts the winner first and keeps the fallbacks that are still worth having.
 *
 * An endpoint that answered a plain read but could not serve log history is
 * kept: the rest of the demo reads contract storage through it, which is
 * PublicNode's exact situation. An endpoint that answered **nothing** is
 * dropped, because keeping it only means every page load waits on a host that
 * is not there.
 *
 * The first fire drill is why this distinction exists. The rule used to be
 * "never remove an endpoint", justified by the first case; the drill pinned a
 * dead host, and the repair dutifully left it in the list behind the working
 * one. The justification did not cover the second case.
 *
 * An endpoint the sweep never reached is kept. The sweep stops at the first
 * passer, so "not probed" says nothing at all about an endpoint, and silence
 * is not evidence.
 *
 * @param current Endpoints as currently pinned, in order.
 * @param winner The endpoint that is to be tried first.
 * @param probed What the sweep learned, for the endpoints it actually tried.
 * @returns The new order, winner first, no duplicates.
 */
export function nextEndpointOrder(
  current: readonly Endpoint[],
  winner: Endpoint,
  probed: readonly EndpointReport[] = [],
): Endpoint[] {
  const unreachable = new Set(
    probed.filter((report) => !report.reachable).map((report) => report.url),
  );

  const rest = current.filter(
    (endpoint) => endpoint.url !== winner.url && !unreachable.has(endpoint.url),
  );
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
 * The region is re-ended to match the file it is going into. `core.autocrlf`
 * is on by default on Windows and this repository has no `.gitattributes`, so
 * the same file is LF in CI and CRLF in a fresh checkout on the author's
 * machine. A rewrite that hard-coded LF would pass every check on Linux and
 * produce a mixed-ending file, and a failing test, on Windows.
 *
 * @param source Current contents of rpc.ts.
 * @param region Replacement region, from {@link renderEndpointsRegion}.
 * @returns The rewritten source, with the line endings the source had.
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
  const endsAt = source.indexOf(REGION_END) + REGION_END.length;
  if (endsAt <= from) {
    throw new Error(`${REGION_END} comes before ${REGION_START} in rpc.ts.`);
  }

  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const reEnded = region.replace(/\r\n/g, "\n").split("\n").join(eol);
  // The region carries its own trailing newline, so the old one goes with it.
  const after = source.slice(endsAt).replace(/^\r?\n/, "");

  return source.slice(0, from) + reEnded + after;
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

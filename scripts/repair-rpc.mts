// Repairs the batch-certify demo's event history by repinning an endpoint.
//
// This is the half of the loop that does the work, and it runs with no model.
// That is a deliberate choice, not a cost compromise: the repair is a search
// over a list of nine candidate endpoints with a binary oracle -- run the
// demo's own scan through the endpoint and see whether it serves at least as
// many events as the recorded baseline. A loop body does that faster than a
// model, deterministically, for nothing, and cannot invent an endpoint that
// does not exist.
//
// What it will NOT do, and why:
//
//   It never lowers LOG_CHUNK_SIZE. An endpoint that caps eth_getLogs below
//   the chunk size simply fails the oracle and is skipped, so the chunk size
//   never needs to move -- and scanHistory.test.ts pins the request count
//   that stopped a burst of HTTP 429, which a smaller chunk would break. A
//   repair that cannot pass the project's own tests is not a repair.
//
//   It never removes an endpoint. A fallback that cannot serve log history
//   still answers the plain reads the rest of the demo makes.
//
// Usage:
//   tsx scripts/repair-rpc.mts            # sweep, repin, rewrite the source
//   tsx scripts/repair-rpc.mts --dry-run  # sweep and report, write nothing

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  SEPOLIA_CHAIN_ID,
  deploymentFor,
} from "../src/features/batch-certify/lib/deployments";
import { SEPOLIA_RPC_ENDPOINTS } from "../src/features/batch-certify/lib/rpc";
import {
  CANDIDATE_ENDPOINTS,
  applyEndpointsRegion,
  bumpLastUpdated,
  clearsBaseline,
  nextEndpointOrder,
  renderEndpointsRegion,
} from "./rpcCandidates";
import {
  baselineShortfall,
  probeEndpoint,
  readBaseline,
  type Endpoint,
  type EndpointReport,
} from "./rpcProbe";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const RPC_PATH = join(ROOT, "src/features/batch-certify/lib/rpc.ts");
const PRIVACY_PATH = join(ROOT, "src/content/privacy.ts");
const REPORT_PATH = join(HERE, "repair-report.json");

/**
 * How hard the sweep tries each endpoint.
 *
 * Far tighter than the probe's budget, and the reason is the job timeout. The
 * sweep may have to work through every candidate, and "nothing works" is
 * precisely the case that has to reach a human -- so it must finish inside the
 * job rather than be killed on its way to that conclusion.
 *
 * The per-scan deadline is what makes the arithmetic hold. A per-request
 * timeout does not: one scan is a head read plus two log reads per block
 * range, so an endpoint that stalls on every chunk would multiply it. Worst
 * case here is two 25-second scans plus one 3-second backoff, so 53 seconds
 * per endpoint, and nine endpoints is under nine minutes.
 */
const SWEEP_BUDGET = {
  maxAttempts: 2,
  requestTimeoutMs: 15_000,
  scanDeadlineMs: 25_000,
  backoffMs: 3_000,
};

/**
 * Hard stop for the whole sweep, in milliseconds.
 *
 * Belt to the per-endpoint budget's braces. If the candidate list grows, or an
 * endpoint finds a way to stall that the per-scan deadline misses, the sweep
 * stops and says so rather than being killed by the job timeout with nothing
 * written and no issue opened.
 */
const SWEEP_DEADLINE_MS = 10 * 60_000;

/** What the repair concluded. */
type RepairState =
  /** No baseline recorded, so there is no oracle to search against. */
  | "no-baseline"
  /** The pinned endpoint answered this time; the outage was transient. */
  | "recovered"
  /** A different endpoint serves the history and has been pinned first. */
  | "repaired"
  /** Nothing on the candidate list serves the history. A human decides. */
  | "no-candidate";

/** The repair's own account of itself, for the workflow and the reviewer. */
type RepairReport = {
  ranAt: string;
  state: RepairState;
  /** One line a human can read without opening the job log. */
  summary: string;
  dryRun: boolean;
  previousPrimary: string;
  newPrimary?: string;
  filesChanged: string[];
  attempts: EndpointReport[];
};

/**
 * The order endpoints are tried in.
 *
 * Endpoints already pinned come first: promoting one of them adds no new
 * third party to the privacy policy, which makes it the smaller change for a
 * human to approve. Only then are new providers considered.
 *
 * @param current Endpoints as currently pinned.
 * @returns Endpoints to probe, most-preferred first, no duplicate URLs.
 */
function sweepOrder(current: readonly Endpoint[]): Endpoint[] {
  const seen = new Set<string>();
  const order: Endpoint[] = [];
  for (const endpoint of [...current, ...CANDIDATE_ENDPOINTS]) {
    if (seen.has(endpoint.url)) continue;
    seen.add(endpoint.url);
    order.push({ provider: endpoint.provider, url: endpoint.url });
  }
  return order;
}

function finish(report: RepairReport, exitCode: number): number {
  writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`\n${report.state.toUpperCase()}: ${report.summary}`);
  return exitCode;
}

async function main(): Promise<number> {
  const dryRun = process.argv.includes("--dry-run");
  const current = [...SEPOLIA_RPC_ENDPOINTS];
  const previousPrimary = current[0].url;

  const base: Omit<RepairReport, "state" | "summary"> = {
    ranAt: new Date().toISOString(),
    dryRun,
    previousPrimary,
    filesChanged: [],
    attempts: [],
  };

  const deployment = deploymentFor(SEPOLIA_CHAIN_ID);
  if (!deployment) {
    return finish(
      {
        ...base,
        state: "no-candidate",
        summary: "No Sepolia deployment configured; there is nothing to repair.",
      },
      1,
    );
  }

  const baseline = readBaseline();
  if (!baseline) {
    return finish(
      {
        ...base,
        state: "no-baseline",
        summary:
          "No baseline recorded, so there is no floor to judge an endpoint against. " +
          "Run `npm run probe:baseline` while the demo is healthy.",
      },
      1,
    );
  }

  const order = sweepOrder(current);
  console.log(
    `Sweeping ${order.length} endpoint(s) for ${deployment.address}, ` +
      `looking for at least ${baseline.issued} issued and ${baseline.revoked} revoked.\n`,
  );

  const attempts: EndpointReport[] = [];
  const sweepEndsAt = Date.now() + SWEEP_DEADLINE_MS;
  let winner: EndpointReport | undefined;
  let ranOutOfTime = false;
  for (const endpoint of order) {
    if (Date.now() >= sweepEndsAt) {
      ranOutOfTime = true;
      console.log(
        `  stop after ${attempts.length} of ${order.length} endpoint(s): out of time`,
      );
      break;
    }

    const report = await probeEndpoint(
      endpoint,
      deployment.address,
      deployment.fromBlock,
      SWEEP_BUDGET,
    );
    attempts.push(report);

    if (clearsBaseline(report, baseline)) {
      console.log(
        `  PASS ${report.provider}: ${report.issued} issued, ${report.revoked} revoked, ` +
          `${report.rangeCount} range(s), ${report.elapsedMs}ms`,
      );
      winner = report;
      // First passer wins. Carrying on would spend minutes to learn nothing
      // that changes the decision.
      break;
    }

    // The same rule that rejected it also words the rejection, so the log
    // cannot describe a check the code no longer makes.
    console.log(
      `  skip ${report.provider}: ` +
        (baselineShortfall(report, baseline) ?? "cleared the baseline"),
    );
  }

  base.attempts = attempts;

  if (!winner) {
    return finish(
      {
        ...base,
        state: "no-candidate",
        summary: ranOutOfTime
          ? `The sweep ran out of time after ${attempts.length} of ${order.length} ` +
            `endpoint(s), so it cannot say whether the rest would have worked. The ` +
            `candidate list has outgrown the budget: shorten it, or raise the ` +
            `sweep deadline and the job timeout together.`
          : `None of the ${attempts.length} endpoint(s) tried can serve the history ` +
            `from block ${deployment.fromBlock}. Every public endpoint on the ` +
            `candidate list has pruned it, caps the range, or is unreachable. ` +
            `Replacing the list, or paying for a provider with log retention, is ` +
            `a human decision.`,
      },
      1,
    );
  }

  if (winner.url === previousPrimary) {
    return finish(
      {
        ...base,
        state: "recovered",
        newPrimary: winner.url,
        summary:
          `${winner.provider} is already pinned first and answered this time ` +
          `(${winner.issued} issued). The outage was transient, so nothing was ` +
          `changed. Nothing to review.`,
      },
      0,
    );
  }

  const order_ = nextEndpointOrder(current, winner, attempts);
  const today = new Date().toISOString().slice(0, 10);

  if (dryRun) {
    return finish(
      {
        ...base,
        state: "repaired",
        newPrimary: winner.url,
        summary:
          `Would pin ${winner.provider} first in place of ${current[0].provider}, ` +
          `and move the privacy policy's date to ${today}. Nothing written (--dry-run).`,
      },
      0,
    );
  }

  writeFileSync(
    RPC_PATH,
    applyEndpointsRegion(
      readFileSync(RPC_PATH, "utf8"),
      renderEndpointsRegion(order_),
    ),
  );
  writeFileSync(
    PRIVACY_PATH,
    bumpLastUpdated(readFileSync(PRIVACY_PATH, "utf8"), today),
  );

  return finish(
    {
      ...base,
      state: "repaired",
      newPrimary: winner.url,
      filesChanged: [
        "src/features/batch-certify/lib/rpc.ts",
        "src/content/privacy.ts",
      ],
      summary:
        `Pinned ${winner.provider} (${new URL(winner.url).hostname}) first in place ` +
        `of ${current[0].provider}: it served ${winner.issued} issued and ` +
        `${winner.revoked} revoked events in ${winner.rangeCount} range(s). The ` +
        `privacy policy's date moved to ${today}, because a visitor's browser now ` +
        `reaches a different third party. Whether that provider is acceptable is ` +
        `the judgement a human is being asked to make.`,
    },
    0,
  );
}

process.exitCode = await main();

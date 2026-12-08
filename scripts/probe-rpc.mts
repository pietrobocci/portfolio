// Health probe for the batch-certify demo's event history.
//
// Runs on a schedule in CI, with no model involved. It is the cheap half of
// the loop: it decides whether something is wrong, and only then is the
// repair woken up.
//
// What it checks, and why that and not "did the request error":
//
//   An endpoint that has pruned the deployment block can answer an
//   eth_getLogs call with an empty array and HTTP 200. The page then renders
//   "No certificates issued yet" and looks fine. That is the failure mode
//   worth catching, so the assertion is a COUNT against a recorded baseline,
//   not the absence of an exception. Events only accumulate on a chain, so
//   "at least as many as last time" is always a safe expectation; fewer
//   means the endpoint is lying.
//
// It deliberately imports SEPOLIA_RPC_ENDPOINTS, the deployment and the scan
// itself from the app, so changing rpc.ts changes exactly what gets probed.
//
// Usage:
//   tsx scripts/probe-rpc.mts                  # check, exit non-zero on failure
//   tsx scripts/probe-rpc.mts --write-baseline # record today's counts
//   tsx scripts/probe-rpc.mts --json           # machine-readable report only

import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  SEPOLIA_CHAIN_ID,
  deploymentFor,
} from "../src/features/batch-certify/lib/deployments";
import { SEPOLIA_RPC_ENDPOINTS } from "../src/features/batch-certify/lib/rpc";
import {
  BASELINE_PATH,
  probeEndpoint,
  readBaseline,
  type Baseline,
  type EndpointReport,
} from "./rpcProbe";

const HERE = dirname(fileURLToPath(import.meta.url));

async function main(): Promise<number> {
  const writeBaseline = process.argv.includes("--write-baseline");
  const jsonOnly = process.argv.includes("--json");
  const log = (line: string) => {
    if (!jsonOnly) console.log(line);
  };

  const deployment = deploymentFor(SEPOLIA_CHAIN_ID);
  if (!deployment) {
    console.error("No Sepolia deployment configured; nothing to probe.");
    return 1;
  }

  log(`Probing ${SEPOLIA_RPC_ENDPOINTS.length} endpoint(s) for ${deployment.address}`);
  log(`from block ${deployment.fromBlock}\n`);

  const reports: EndpointReport[] = [];
  for (const endpoint of SEPOLIA_RPC_ENDPOINTS) {
    const report = await probeEndpoint(
      endpoint,
      deployment.address,
      deployment.fromBlock,
    );
    reports.push(report);
    log(
      report.ok
        ? `  OK   ${report.provider}: ${report.issued} issued, ${report.revoked} revoked, ` +
            `${report.rangeCount} range(s), ${report.elapsedMs}ms, attempt ${report.attempts}`
        : `  FAIL ${report.provider}: ${report.error}`,
    );
  }

  if (writeBaseline) {
    const healthy = reports.filter((report) => report.ok);
    if (healthy.length === 0) {
      console.error("\nRefusing to record a baseline: no endpoint answered.");
      return 1;
    }
    // The lowest healthy count, so the baseline is a floor every provider
    // can clear rather than the best one's score.
    const baseline: Baseline = {
      recordedAt: new Date().toISOString().slice(0, 10),
      issued: Math.min(...healthy.map((report) => report.issued)),
      revoked: Math.min(...healthy.map((report) => report.revoked)),
    };
    writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
    log(`\nBaseline written: ${baseline.issued} issued, ${baseline.revoked} revoked.`);
    return 0;
  }

  const baseline = readBaseline();
  if (!baseline) {
    console.error(
      "\nNo baseline recorded. Run with --write-baseline while the demo is healthy.",
    );
    return 1;
  }

  // The first endpoint is the one the browser actually uses; the rest are
  // fallbacks. A degraded fallback is worth reporting but is not an outage.
  const [primary, ...fallbacks] = reports;
  const failures: string[] = [];

  if (!primary.ok) {
    failures.push(`${primary.provider} (primary) did not answer: ${primary.error}`);
  } else if (primary.issued < baseline.issued) {
    failures.push(
      `${primary.provider} (primary) served ${primary.issued} issued events, ` +
        `below the baseline of ${baseline.issued}. An endpoint that has pruned ` +
        `history answers with an empty list and HTTP 200.`,
    );
  }

  // Fallbacks are reported, never escalated. PublicNode has pruned the
  // deployment block and cannot serve log history at all -- that is a known,
  // accepted state, documented in rpc.ts, and it is why it sits second rather
  // than first. Failing the run on it would mean an alarm that is permanently
  // on, which is the fastest way to teach everyone to ignore the alarm.
  const warnings = fallbacks
    .filter((report) => !report.ok || report.issued < baseline.issued)
    .map(
      (report) =>
        `${report.provider} (fallback) cannot serve the history: ` +
        `${report.error ?? `${report.issued} issued, below ${baseline.issued}`}`,
    );

  const summary = {
    checkedAt: new Date().toISOString(),
    baseline,
    contract: deployment.address,
    fromBlock: deployment.fromBlock.toString(),
    healthy: failures.length === 0,
    failures,
    warnings,
    endpoints: reports,
  };

  if (jsonOnly) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    for (const warning of warnings) console.log(`\n  WARN ${warning}`);
    if (failures.length > 0) {
      console.log("\nFAILED:");
      for (const failure of failures) console.log(`  - ${failure}`);
    } else {
      console.log("\nHealthy.");
    }
  }

  // Written for the workflow to read without re-running the probe.
  writeFileSync(
    join(HERE, "probe-report.json"),
    `${JSON.stringify(summary, null, 2)}\n`,
  );

  return failures.length === 0 ? 0 : 1;
}

process.exitCode = await main();

// Renders the body of the pull request or issue the RPC health loop opens.
//
// A script rather than a heredoc in the workflow, for one reason that
// matters: every line below quotes text that came from a third-party server,
// or from a model that was fed that text. Building the body here and handing
// `gh` a --body-file means none of it passes through a shell, so no endpoint's
// error message can be parsed as a command or as workflow syntax. The
// escaping itself lives in loopText.ts, under test.
//
// Usage:
//   tsx scripts/render-loop-comment.mts pr    > body.md
//   tsx scripts/render-loop-comment.mts issue > body.md

import { readFileSync } from "node:fs";

import { MAX_SUMMARY, cell, clip, defuseMentions } from "./loopText";

const KIND = process.argv[2];

/**
 * Reads one of the loop's JSON reports.
 *
 * @param path Report to read.
 * @returns The report, or an empty object when the step that writes it never
 *   ran.
 */
function readReport(path: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * Reads the model-written diagnosis, if there is one.
 *
 * @returns The diagnosis as a blockquote, or undefined when the step was
 *   skipped or failed. Both are ordinary outcomes: it is optional by design.
 */
function readDiagnosis(): string | undefined {
  try {
    const text = readFileSync("scripts/loop-diagnosis.md", "utf8").trim();
    // Defused again here. diagnose-loop.mts already did it, but this is the
    // step that actually posts, and the escaping is cheap and idempotent.
    return text.length > 0 ? defuseMentions(text) : undefined;
  } catch {
    return undefined;
  }
}

/** What one endpoint did when it was tried. */
type Attempt = {
  provider?: string;
  ok?: boolean;
  issued?: number;
  revoked?: number;
  rangeCount?: number;
  elapsedMs?: number;
  error?: string;
};

// probe-failure.json is the report from the run that FAILED, copied aside
// before the self-check re-ran the probe and overwrote probe-report.json.
// Falling back to the live report keeps local use working.
const probe = {
  ...readReport("scripts/probe-report.json"),
  ...readReport("scripts/probe-failure.json"),
};
const repair = readReport("scripts/repair-report.json");

/**
 * The checks the workflow ran, and how each came out.
 *
 * Read from the environment rather than listed here. The first version named
 * the commands in this file, the workflow's type check later became a build,
 * and the pull request went on advertising `npx tsc --noEmit` — two copies of
 * one truth, which is the thing the rest of this loop is built to avoid.
 *
 * @returns Markdown table rows, including the header.
 */
function checkTable(): string[] {
  const checks: [string, string][] = [
    ["allowlist", process.env.SCOPE_STATE ?? "unknown"],
    ["`npm run build`", process.env.CHECK_BUILD ?? "unknown"],
    ["`npm test`", process.env.CHECK_TESTS ?? "unknown"],
    ["`npm run probe`, against the live endpoints", process.env.CHECK_REPROBE ?? "unknown"],
  ];

  return [
    "| Check | Outcome |",
    "| --- | --- |",
    ...checks.map(([name, outcome]) => `| ${name} | \`${cell(clip(outcome))}\` |`),
  ];
}

/** Checks the workflow reported as failed, by name. */
function failedChecks(): string[] {
  const named: [string, string | undefined][] = [
    ["allowlist", process.env.SCOPE_STATE],
    ["build", process.env.CHECK_BUILD],
    ["tests", process.env.CHECK_TESTS],
    ["re-probe", process.env.CHECK_REPROBE],
  ];
  return named
    .filter(([, outcome]) => outcome === "failure")
    .map(([name]) => name);
}

const lines: string[] = [];

if (KIND === "pr") {
  lines.push(
    "The scheduled probe found the certificate history unreadable, and the",
    "repair repinned an endpoint that can serve it. No model chose that",
    "endpoint: the repair walks a candidate list and keeps the first one that",
    "still serves the oldest certificate named in the baseline, and at least",
    "as many events as the recorded floor.",
    "",
    `**What it did** — ${clip(repair.summary, MAX_SUMMARY)}`,
    "",
    "**Checks that ran after the edit**, as workflow steps rather than on the",
    "repair's own word for it:",
    "",
    ...checkTable(),
    "",
    "**Check before merging**",
    "",
    "- A visitor's browser now reaches a different third party, and",
    "  `src/content/privacy.ts` lists the providers in pinned order. Whether",
    "  that provider is acceptable is a judgement, not a build failure. It is",
    "  the reason this merge is manual.",
    "- Open the Vercel preview and look at the history panel. A pull request",
    "  opened with `GITHUB_TOKEN` does not trigger other workflows, so this",
    "  job's own checks are the only ones that ran.",
  );
} else {
  // Which check stopped it is the whole point of the issue. Without it the
  // reader has a failure and no idea whether the endpoints are the problem or
  // the repair is -- which is exactly the hole the first fire drill found.
  const stopped = failedChecks();

  lines.push(
    "The scheduled probe failed and the repair did not produce a change that",
    "passed its own checks. Nothing was committed.",
    "",
    `**What the repair concluded** — \`${clip(repair.state) || "it did not run"}\``,
    "",
    clip(repair.summary, MAX_SUMMARY) || "The repair wrote no report.",
    "",
    stopped.length > 0
      ? `**What stopped it** — the ${stopped.join(" and ")} check failed.`
      : "**What stopped it** — the repair produced no usable change.",
    "",
    ...checkTable(),
  );

  const runUrl = process.env.RUN_URL;
  if (runUrl) {
    lines.push("", `The failing step's output is in the run log: ${runUrl}`);
  }
}

const failures = Array.isArray(probe.failures) ? probe.failures : [];
if (failures.length > 0) {
  lines.push("", "**What the probe saw**", "", "```");
  for (const failure of failures) lines.push(clip(failure));
  lines.push("```");
}

const attempts: Attempt[] = Array.isArray(repair.attempts) ? repair.attempts : [];
if (attempts.length > 0) {
  lines.push(
    "",
    "**Endpoints tried**, in order. Endpoints already pinned come first,",
    "because promoting one of them adds no new third party.",
    "",
    "| Endpoint | Result |",
    "| --- | --- |",
  );
  for (const attempt of attempts) {
    const outcome = attempt.ok
      ? `${attempt.issued} issued, ${attempt.revoked} revoked, ${attempt.rangeCount} range(s), ${attempt.elapsedMs}ms`
      : clip(attempt.error) || "unreachable";
    lines.push(`| ${cell(clip(attempt.provider))} | ${cell(outcome)} |`);
  }
}

const diagnosis = readDiagnosis();
if (diagnosis) {
  lines.push(
    "",
    "**A guess at the cause**, written by a model from the table above and",
    "nothing else. It is a reading of the evidence, not a verified finding,",
    "and no part of the repair depended on it:",
    "",
    diagnosis,
  );
}

lines.push(
  "",
  "---",
  "",
  "Opened by the RPC health loop, which runs on no paid API. Kill switch:",
  "repository variable `LOOP_ENABLED=false`. The design and its limits are in",
  "`docs/modules/rpc-health-loop.md`.",
);

process.stdout.write(`${lines.join("\n")}\n`);

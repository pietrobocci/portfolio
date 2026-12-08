// Renders the body of the pull request or issue the RPC health loop opens.
//
// A separate file rather than a heredoc in the workflow, for one reason that
// matters: every line below quotes text that came from a third-party server.
// Building the body here and handing `gh` a --body-file means that text never
// passes through a shell, so no endpoint's error message can be parsed as a
// command or as workflow syntax. It is clipped and fenced as well, because
// the body is also read by humans in a hurry.
//
// Usage:
//   node scripts/render-loop-comment.mjs pr    > body.md
//   node scripts/render-loop-comment.mjs issue > body.md

import { readFileSync } from "node:fs";

const KIND = process.argv[2];
const MAX_FIELD = 300;

/**
 * Reads one of the loop's JSON reports.
 *
 * @param {string} path Report to read.
 * @returns {Record<string, unknown>} The report, or an empty object when the
 *   step that writes it never ran.
 */
function readReport(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

/**
 * Flattens untrusted text to one bounded line.
 *
 * @param {unknown} value Text from a third-party server.
 * @returns {string} One line, at most 300 characters.
 */
function clip(value) {
  return String(value ?? "").replace(/\s+/g, " ").slice(0, MAX_FIELD);
}

/**
 * Escapes a value for a Markdown table cell.
 *
 * A pipe inside third-party error text would otherwise split the row and
 * silently drop the rest of the message.
 *
 * @param {string} value Already-clipped text.
 * @returns {string} The same text, safe inside a table cell.
 */
function cell(value) {
  return value.split("|").join("&#124;");
}

// probe-failure.json is the report from the run that FAILED, copied aside
// before the self-check re-ran the probe and overwrote probe-report.json.
// Falling back to the live report keeps `npm`-less local use working.
const probe = {
  ...readReport("scripts/probe-report.json"),
  ...readReport("scripts/probe-failure.json"),
};
const repair = readReport("scripts/repair-report.json");

const lines = [];

if (KIND === "pr") {
  lines.push(
    "The scheduled probe found the certificate history unreadable, and the",
    "repair repinned an endpoint that can serve it. No model was involved:",
    "the repair walks a candidate list and keeps the first endpoint that",
    "serves at least as many events as the recorded baseline.",
    "",
    `**What it did** — ${clip(repair.summary)}`,
    "",
    "**Checks that ran after the edit, as workflow steps**",
    "",
    "- `npx tsc --noEmit` — the repair rewrites TypeScript source.",
    "- `npm test` — including the request-count test that pins the fix for an",
    "  earlier burst of HTTP 429.",
    "- `npm run probe` — against the live endpoints, through the newly pinned one.",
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
  lines.push(
    "The scheduled probe failed and the repair did not produce a change that",
    "passed its own checks. Nothing was committed.",
    "",
    `**Where it stopped** — \`${clip(repair.state || "repair did not run")}\``,
    "",
    clip(repair.summary) || "The repair wrote no report.",
  );
}

const failures = Array.isArray(probe.failures) ? probe.failures : [];
if (failures.length > 0) {
  lines.push("", "**What the probe saw**", "", "```");
  for (const failure of failures) lines.push(clip(failure));
  lines.push("```");
}

const attempts = Array.isArray(repair.attempts) ? repair.attempts : [];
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

lines.push(
  "",
  "---",
  "",
  "Opened by the RPC health loop, which runs on no paid API. Kill switch:",
  "repository variable `LOOP_ENABLED=false`. The design and its limits are in",
  "`docs/modules/rpc-health-loop.md`.",
);

process.stdout.write(`${lines.join("\n")}\n`);

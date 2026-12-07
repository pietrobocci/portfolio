# RPC health loop

A scheduled probe that watches the batch-certify demo's event history, and an
agent that repairs it when it breaks. The probe runs with no model at all; the
agent wakes only on a confirmed failure, may edit three files, and never
merges anything.

## Why it exists

In November 2026 the pinned public RPC endpoint pruned the contract's
deployment block out of its retention window. The demo kept rendering. The
history panel simply went empty, and nothing in the page or the logs said so.
The outage was found by opening the page by hand, days later.

That is the failure this watches for: not a crash, but a confident wrong
answer. An endpoint that has pruned history can reply to `eth_getLogs` with an
empty array and HTTP 200, which the page renders as "No certificates issued
yet".

## What runs, and when

| Stage | Trigger | Cost | Outcome |
| --- | --- | --- | --- |
| Probe | Every 6 hours, or `workflow_dispatch` | None — no model | Exit 0 healthy, exit 1 failing |
| Repair | Only on a failing probe | One agent run | A branch and a pull request, or an issue |
| Self-check | After the agent, before the pull request | None | Decides which of the two the repair becomes |
| Merge | A human | — | The only irreversible step |

## The assertion, and why it is a count

`scripts/probe-rpc.mts` does not check that the request succeeded. It checks
how many `CertificateIssued` events the endpoint served, against a floor
recorded in `scripts/rpc-baseline.json` while the demo was known healthy.

Events only accumulate on a chain, so "at least as many as last time" is a
safe expectation forever. Fewer than the baseline means the endpoint is
answering without the data, which is the case an error check misses entirely.

Record a new baseline after issuing more certificates:

```bash
npm run probe:baseline
```

The recorded value is the **lowest** count across the endpoints that answered,
so it is a floor every provider must clear rather than the best one's score.

## One code path, not two

`src/features/batch-certify/lib/scanHistory.ts` holds the scan — chunking,
sequencing, the revocation join. Both the React component and the probe import
it and differ only in how they reach the chain: a wagmi client in the browser,
a standalone viem client in the probe, both passed in as a `HistoryReader`.

This is the point of the module existing. While the scan lived inside
`CertificateHistory.tsx`, any check had to reimplement it, and would have been
checking a copy. A monitor that passes while the page is broken is worse than
no monitor.

The probe imports `SEPOLIA_RPC_ENDPOINTS` and the deployment from the app for
the same reason: editing `rpc.ts` changes exactly what gets probed.

## Failures the probe tolerates

- **Retries.** Three attempts per endpoint with doubling backoff. CI runners
  share outbound IP addresses, so a single HTTP 429 says more about the
  neighbours than about the endpoint.
- **Degraded fallbacks warn, they do not fail.** PublicNode has pruned the
  deployment block and cannot serve log history at all. That is a known,
  accepted state — it is why Tenderly is pinned first — so it is reported as a
  warning. Failing on it would mean an alarm that is permanently on, and an
  alarm that is always on is an alarm nobody reads.
- **A local network that blocks the endpoint.** Run the probe from a network
  that resolves the endpoint's real address. A DNS filter that sinkholes it
  produces a failure that says more about the network than about the chain,
  which is one more reason the real sensor runs in CI rather than on a laptop.

## What constrains the agent

The agent is told it may edit only `lib/rpc.ts`, `lib/scanHistory.ts` and
`src/content/privacy.ts`. That instruction is not trusted: the workflow runs
`git diff --name-only` against the allowlist afterwards and discards the whole
change if anything else was touched.

Other limits: `--max-turns 20`, a 30-minute job timeout, a `concurrency` group
so two repairs cannot race, and a dedupe step that stops the run if a
`rpc-health` pull request or issue is already open. Without that last one, a
week-long outage would open a new pull request every six hours.

The probe's failure text is third-party output. It is flattened and clipped to
300 characters before it reaches the prompt, and it is wrapped in a tag that
tells the agent to read it as data.

## The self-check

`npm test` and `npm run probe` run again after the agent, as workflow steps.
Green opens a pull request; red discards the change and opens an issue with
the diagnosis. The agent's own account of whether it worked is not part of
this decision.

A pull request opened with `GITHUB_TOKEN` does not trigger other workflows, so
these in-job checks are the only ones that run. The pull request body points
the reviewer at the Vercel preview.

## What a human has to decide

Swapping or adding an endpoint means a new third party receives visitors' IP
addresses, so `src/content/privacy.ts` must name it and its `lastUpdated` date
must move. The agent is told to make that edit; whether the new provider is
acceptable is a judgement, not a build failure, and it is the reason the merge
stays manual.

## Turning it off

Set the repository variable `LOOP_ENABLED` to `false`
(Settings → Secrets and variables → Actions → Variables). The probe keeps
running and reporting; only the agent stops.

## Limits worth stating plainly

- GitHub suspends scheduled triggers on a public repository after 60 days
  without activity, and re-enabling is manual. This loop is unattended between
  pushes, not unattended forever.
- The probe only covers the event history. Verification, issuing and revoking
  read and write contract storage and are not watched.
- A repair is only as good as the endpoints available to replace the broken
  one. If every public endpoint has pruned the deployment block, the correct
  outcome is the issue, not a pull request.

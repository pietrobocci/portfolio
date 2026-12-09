# RPC health loop

A scheduled probe that watches the batch-certify demo's event history, and a
repair that repins an endpoint when it breaks. Neither half calls a model.
The repair wakes only on a confirmed failure, may edit two files, and never
merges anything.

It costs nothing to run: GitHub's standard runners are free and unlimited on
a public repository, and there is no API key.

## Why it exists

In November 2026 the pinned public RPC endpoint pruned the contract's
deployment block out of its retention window. The demo kept rendering. The
history panel simply went empty, and nothing in the page or the logs said so.
The outage was found by opening the page by hand, days later.

That is the failure this watches for: not a crash, but a confident wrong
answer. An endpoint that has pruned history can reply to `eth_getLogs` with an
empty array and HTTP 200, which the page renders as "No certificates issued
yet".

## Why there is no model in it

The first version of this workflow called a coding agent to diagnose the
failure and write the fix. The model was taken out before the loop was ever
switched on, and the reason is the shape of the problem rather than the price:

the repair is a **search over a list of nine candidate endpoints with a binary
oracle**. Run the demo's own scan through an endpoint; keep it if it still
serves the oldest certificate and at least as many events as the recorded
baseline; otherwise try the next. A loop
body does that faster than a model would, deterministically, and cannot
invent an endpoint that does not exist.

The judgement that is actually left over — may a new third party receive
visitors' IP addresses — is not a judgement a model should make unsupervised
either. It belongs to the human who merges, which is where it already was.

There is one model call left, and it is deliberately the only one. Turning
nine endpoint failures into a paragraph a maintainer can act on *is* a
language task, so `scripts/diagnose-loop.mts` asks Gemini's free tier — the
same tier the site's assistant runs on — for a reading of the evidence, and
the comment body labels it as exactly that. Three properties keep it from
being a liability: nothing depends on it, because the repair has already been
chosen and verified by the time it runs; it costs nothing; and it cannot fail
the loop, because a missing key, a retired model or a timeout all end in the
section simply not appearing. Its token count goes in the job summary, per
run, because a free tier is not a reason to stop counting — it is the thing
that quietly stops being free.

Being honest about what this claim is worth: the model version was designed
and written, not operated. It never ran against a real outage, so this is a
design decision taken before deployment, not a measurement of two versions in
production.

## What runs, and when

| Stage | Trigger | Cost | Outcome |
| --- | --- | --- | --- |
| Probe | Every 6 hours, or `workflow_dispatch` | None | Exit 0 healthy, exit 1 failing |
| Repair | Only on a failing probe | None | One of four states, below |
| Self-check | After the repair, before the pull request | None | Decides pull request or issue |
| Diagnosis | After the self-check, for a human to read | One free-tier call | A paragraph, or nothing |
| Merge | A human | — | The only irreversible step |

The repair reports one of four states, and the workflow reacts to the state
rather than to an exit code:

| State | Meaning | What opens |
| --- | --- | --- |
| `repaired` | A different endpoint serves the history and was pinned first | A pull request, if the self-check passes |
| `recovered` | The pinned endpoint answered this time; the outage was transient | Nothing. Recorded in the job summary |
| `no-candidate` | Nothing on the list can serve the history | An issue |
| `no-baseline` | No floor has been recorded, so there is no oracle | An issue |

`recovered` exists because a loop that opens a pull request for a thirty-second
blip is a loop people switch off.

## The assertion: a named event, and a count

`scripts/probe-rpc.mts` does not check that the request succeeded. It checks
what the endpoint served, against `scripts/rpc-baseline.json`, recorded while
the demo was known healthy:

```json
{
  "recordedAt": "2026-12-09",
  "issued": 2,
  "revoked": 0,
  "anchor": {
    "batchKey": "0x6616c432…",
    "batchId": "LOT-2026-0042",
    "block": 11674807
  }
}
```

**The anchor** names the oldest issue event and asks whether the endpoint
still serves it. That is the right question to ask a provider that drops old
log history, because what it keeps is a *window* that runs to the chain head:
"do you still have the deepest event?" settles whether that window still
begins before the history does, and if it does, everything after it is served
too.

The anchor also never needs updating. The first event stays the first forever,
so unlike a count it cannot go stale — which matters, because the way a check
rots is not an error, it is a silent weakening.

**The count floor** stays, and catches what the anchor cannot: a gap in the
middle of the history, from an indexing fault rather than from pruning. Both
counts are checked, since a revocation is a separate event type fetched by a
separate call, so an endpoint can serve one and not the other.

A count alone was not enough, and the hole is worth spelling out. With three
certificates issued and a floor of two, an endpoint whose window begins after
the first event serves the second and third, clears the floor, and leaves the
page missing its oldest row. The anchor refuses it. The floor cannot.

The repair uses the same rule — `baselineShortfall` in `scripts/rpcProbe.ts`,
called by the probe for the pinned endpoint, by the probe again for the
fallback warnings, and by `clearsBaseline` for a replacement. It used to be
three separate expressions, and they had already drifted: the repair checked
both counts while the probe checked only one, so an endpoint could pass the
scheduled check and still be refused as its own replacement.

### Recording a baseline

```bash
npm run probe:baseline          # counts and anchor, from the healthy endpoints
npm run probe:baseline -- --force   # ...even if that weakens the recorded one
```

The counts recorded are the **lowest** across the endpoints that answered, so
the floor is one every provider must clear rather than the best one's score.
The anchor is the deepest event any of them could see, not one endpoint's view
of it: taken from a provider whose window already starts late, it would record
the second event as if it were the first, and every later check would be blind
to the loss of the real first one.

Without `--force` a write is **refused** if it would lower a count or move the
anchor to a different event. The baseline is the one value in the loop that
does not come from a provider, so it is the one value a provider must not be
able to talk down — and the shape of this failure is a provider answering with
less than it used to. `--force` exists for the day the drop is real.

Verify an anchor by hand against contract state rather than against the logs
it came from — `getCertificate(batchId)` reads storage, so even an endpoint
that cannot serve log history answers it. The current anchor was checked that
way through two providers, one of them PublicNode.

## One code path, at two levels

`src/features/batch-certify/lib/scanHistory.ts` holds the scan — chunking,
sequencing, the revocation join. The React component and the probe both import
it and differ only in how they reach the chain: a wagmi client in the browser,
a standalone viem client in the probe, both passed in as a `HistoryReader`.

This is the point of the module existing. While the scan lived inside
`CertificateHistory.tsx`, any check had to reimplement it, and would have been
checking a copy. A monitor that passes while the page is broken is worse than
no monitor.

The same argument applies one level up. `scripts/rpcProbe.ts` holds "probe one
endpoint", and the probe and the repair both import it. If the repair had its
own copy, it could certify an endpoint the probe would then reject, and the
loop would open a pull request that fails its own self-check.

## What the repair will not do

- **It never lowers `LOG_CHUNK_SIZE`.** An endpoint that caps `eth_getLogs`
  below the chunk size fails the oracle and is skipped, so the chunk size
  never needs to move. It must not move either:
  `scanHistory.test.ts` pins the request count that ended a burst of HTTP 429
  caused by scanning in small parallel chunks, and a smaller chunk fails that
  test. A repair that cannot pass the project's own tests is not a repair, so
  a range cap becomes an issue for a human rather than a silent regression.
- **It removes an endpoint only when that endpoint answered nothing.** A
  fallback that answers `eth_blockNumber` and refuses log history is kept —
  the rest of the demo reads contract storage through it, which is
  PublicNode's exact situation. A host that does not resolve is dropped,
  because keeping it only means every page load waits on it first. An
  endpoint the sweep never reached is kept: the sweep stops at the first
  passer, so silence about an endpoint is not evidence against it.

  The rule used to be "never remove an endpoint", justified by the first case
  alone. The second fire drill pinned a dead host, and the repair dutifully
  promoted the working endpoint and left the dead one in the list behind it.
  Telling the two apart needs a signal the probe was not recording, so
  `EndpointReport` now carries `reachable` as well as `ok`.
- **It never edits `scanHistory.ts`.** The allowlist is
  `lib/rpc.ts` and `src/content/privacy.ts`, and nothing else.

## Where the replacement endpoints come from

`scripts/rpcCandidates.ts` holds the candidate list. It is a list of
candidates, not of known-good endpoints: every entry is verified against the
live chain before it can be pinned.

That distinction is not pedantic. The list was assembled by surveying public
Sepolia endpoints by hand, and a survey run from a filtered network cannot
tell "this endpoint has pruned the history" apart from "this name does not
resolve here". The CI sweep is the real survey, and it is the only one whose
verdict the repair acts on.

Endpoints already pinned are probed first. Promoting an existing fallback adds
no new third party to the privacy policy, which makes it the smaller change
for a human to approve.

## Budgets, and the timeout bug that is easy to ship

A per-request timeout is **not** a budget for a scan. One scan is a head read
plus two log reads per block range — five requests today, more as the chain
grows. An endpoint that accepts the connection and then stalls on every chunk
multiplies the per-request timeout by the request count, which is how a sweep
that looks like it fits inside the job turns out not to.

So each attempt carries a deadline around the whole scan, on top of the
per-request timeout. `withDeadline` in `scripts/rpcProbe.ts` is unit-tested
against a promise that never settles, because this is a bug that stays
invisible in every green run.

| | Per request | Per scan | Attempts | Worst case per endpoint |
| --- | --- | --- | --- | --- |
| Probe | 30s | 90s | 3, doubling backoff | ~4.7 min, over 2 pinned endpoints |
| Sweep | 15s | 25s | 2, 3s backoff | ~53s, over 9 candidates ≈ 9 min |

The probe can afford three attempts because CI runners share outbound IP
addresses and a single HTTP 429 says more about the neighbours than about the
endpoint. The sweep cannot: it may have to work through every candidate, and
"nothing works" is precisely the conclusion that has to reach a human, so it
must finish inside the job rather than be killed on its way there.

Behind both sits a ten-minute deadline on the sweep as a whole. If the
candidate list grows, or an endpoint stalls in a way the per-scan deadline
misses, the sweep stops and reports `no-candidate` with "ran out of time after
K of N" instead of letting the 30-minute job timeout kill it with nothing
written and no issue opened. An honest partial answer beats a silent death.

## The self-check

`npm run build`, `npm test` and `npm run probe` run again after the repair,
as workflow steps. Green opens a pull request; red discards the change and
opens an issue.

It is `npm run build` and not a bare `npx tsc --noEmit`, and the first fire
drill is why. Next generates types into `.next/types`, so a bare type check
on a fresh checkout fails on `LayoutProps` in `app/layout.tsx` and can never
pass in CI. It passed locally only because `.next` happened to be there. The
build is the project’s real type gate and catches a broken build as well.

The repair’s own account of whether it worked is not part of this decision.

A pull request opened with `GITHUB_TOKEN` does not trigger other workflows, so
these in-job checks are the only ones that run. The pull request body points
the reviewer at the Vercel preview.

## What constrains the repair

The script may write only two files, and that instruction is not trusted: the
workflow runs `git diff --name-only` against an allowlist afterwards and
discards the whole change if a tracked file outside it was touched. The thing
being guarded against is now a bug in the script rather than a model's
judgement, which deserves the same check and not a weaker one.

`git diff` says nothing about **untracked** files, so the allowlist alone is
not enough to decide what gets committed. The pull request step therefore
names the two files explicitly instead of running `git add -A`, which means
the commit cannot carry a file the allowlist never saw.

Other limits: a `concurrency` group so two repairs cannot race, a 30-minute
job timeout, and a dedupe step that stops the run if a `rpc-health` pull
request or issue is already open. Without that last one, a week-long outage
would open a new pull request every six hours.

Endpoint error text is third-party output. It is flattened and clipped to 300
characters where it is produced, and the pull request and issue bodies are
rendered to a file by `scripts/render-loop-comment.mts` rather than assembled
in the shell, so that text never reaches a command line.

The model-written diagnosis gets one more layer, in `scripts/loopText.ts` and
under test there. A comment body is not a neutral container: GitHub notifies
whoever owns a login named as `@name`, and nothing in this loop has been read
by a human before it is posted — so a model that was just fed error text from
strangers must not be able to pull real people into the thread. A zero-width
space after the `@` leaves the prose readable and the mention dead, HTML
comments are escaped so the body cannot hide part of itself, and the result is
quoted as a blockquote rather than fenced, because prose containing a fence
cannot break out of a blockquote. The escaping is applied again by the step
that posts: it is cheap, it is idempotent, and the two steps sharing a job is
a fact about today's workflow rather than a property of the text.

## How the source edit is made

`rpc.ts` carries two marker comments around the endpoint array, and the repair
rewrites only what lies between them. A marked region rather than a parsed
file, because the edit has to be small enough that a reviewer sees at a glance
that the surrounding prose and exports were untouched: in practice the diff is
one added line in the array and one changed date.

The region holds no comments. A comment naming a provider would become false
the moment the array is rewritten, and a stale comment is worse than none.

`scripts/rpcCandidates.test.ts` asserts that rendering the currently pinned
endpoints reproduces the file byte for byte. If the markers are ever dropped,
or the generated form drifts from the hand-written one, that test fails here
instead of the loop opening a pull request full of noise.

## What a human has to decide

Swapping or reordering an endpoint means a different third party receives
visitors' IP addresses, and `src/content/privacy.ts` lists the providers in
pinned order. The repair moves its `lastUpdated` date; whether the new
provider is acceptable is a judgement, not a build failure, and it is the
reason the merge stays manual.

## What it needs from the repository

One setting, and it is not something a workflow can grant itself:

> Settings → Actions → General → Workflow permissions →
> **Allow GitHub Actions to create and approve pull requests**

The job asks for `pull-requests: write`, which overrides the repository's
default token permissions, but that toggle is separate and sits above it.
Without it the repair runs, verifies its fix, and then fails at `gh pr create`
with "GitHub Actions is not permitted to create or approve pull requests" —
having done all the work and published none of it. Check it with:

```bash
gh api repos/OWNER/REPO/actions/permissions/workflow
```

Nothing else is required. `GEMINI_API_KEY` is optional, and `LOOP_ENABLED`
only has to exist when the loop is being switched off.

## Turning it off

Set the repository variable `LOOP_ENABLED` to `false`
(Settings → Secrets and variables → Actions → Variables). The probe keeps
running and reporting; only the repair stops.

## Limits worth stating plainly

- GitHub suspends scheduled triggers on a public repository after 60 days
  without activity, and re-enabling is manual. This loop is unattended between
  pushes, not unattended forever.
- The probe only covers the event history. Verification, issuing and revoking
  read and write contract storage and are not watched.
- The anchor needs no maintenance, but the count floor does: it is only as
  recent as the last `npm run probe:baseline`. Forgetting it leaves the floor
  low, which weakens the one check that would catch a gap in the middle of the
  history. It fails in the safe direction -- a stale floor is a laxer check,
  never a false alarm -- but "no maintenance at all" would be too strong a
  claim.
- A repair is only as good as the endpoints available to replace the broken
  one. If every public endpoint has pruned the deployment block, the correct
  outcome is the issue, not a pull request — and that outcome is likely enough
  that it is a designed state rather than an edge case.
- The `repaired` path has been observed end to end. A dead endpoint was
  pinned on a branch and the workflow dispatched against it, three times:

  1. The repair found a working endpoint, then failed the self-check and
     opened an issue having committed nothing. The self-check was the broken
     part — it ran a bare type check, which cannot pass on a fresh checkout
     — and that is precisely the outcome a self-check exists for.
  2. With the check fixed, the loop ran the whole way and opened a pull
     request. Its result exposed two defects: a dead endpoint kept as a
     fallback, and a body advertising a check the workflow no longer ran.
  3. With those fixed, the pull request carried only the privacy date — the
     repair had reached the same endpoint list `main` already had.

  All three drills ran on a branch, so the live demo was never broken. What
  has **not** been observed is a real outage: every drill knew in advance
  which endpoint was dead.

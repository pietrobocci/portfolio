# Portfolio

Personal site of Pietro Bocci: a short introduction, a CV, and a live demo of
the [Batch Certify](https://github.com/pietrobocci/batch-certify) dApp.

Built with Next.js (App Router), TypeScript and Tailwind CSS. Every page is
statically rendered and there is no database. Two things are dynamic: the demo,
which runs entirely in the browser and talks to the Sepolia testnet through the
visitor's wallet or a public RPC endpoint, and the assistant on the home page,
which is served by a single API route.

## Running it

```bash
npm install
npm run dev
```

| Command | What it does |
| --- | --- |
| `npm run dev` | Development server on http://localhost:3000 |
| `npm run build` | Production build, including a full type check |
| `npm test` | Vitest suite over the pure logic of the demo |
| `npm run lint` | ESLint |
| `npm run probe` | Checks that the public RPC endpoints still serve the demo's event history |
| `npm run probe:baseline` | Records the oldest certificate and today's event counts as what `npm run probe` asserts against |
| `npm run repair` | Finds an endpoint that can still serve the history and repins it |
| `npm run repair:dry` | The same search, reporting what it would change without writing |

## The assistant

The home page carries an agent that answers questions about the projects and
reads two live sources: the Batch Certify contract on Sepolia and the public
GitHub account. `/assistant` explains how it works; `docs/ask-bot-design.md`
is the design note it came from.

| Variable | Needed? | What it does |
| --- | --- | --- |
| `GEMINI_API_KEY` | For the assistant | Server-side only. Without it the endpoint answers 503 and the widget is not rendered, so the site works as a plain portfolio. |
| `GITHUB_TOKEN` | No | Raises GitHub's anonymous 60-requests-per-hour ceiling. Responses are cached for ten minutes, so the site runs without one. |

Put them in `.env.local` for development (git-ignored) and in the host's
environment variables for production.

## Layout

```
src/app/                    pages — no web3 dependency
src/app/api/ask/            the assistant's only endpoint
src/content/                every piece of copy, as typed objects
src/components/             presentation components
src/features/ask/           the agent: loop, tools, provider, rendering
src/features/batch-certify/ the embedded dApp
```

The dApp is mounted through `DemoMount.tsx`, a client component that imports it
with `ssr: false`: wagmi reaches for `window`, so it must never be evaluated
during the server render.

## Keeping the demo in sync with the contract

`src/features/batch-certify/abi.ts` and `lib/deployments.ts` are **copies** of
the deployment output from the `batch-certify` repository, not imports. That is
deliberate — a workspace would cost more than it saves for two files — but it
means the copies go stale on their own.

**After redeploying the contract, update both files.** `deployments.ts` needs
the address, the explorer base URL and the deployment block; the history panel
scans logs from that block, because a public RPC refuses a scan from genesis.

While `deployments` is empty, the demo page renders a "landing soon" notice
instead of broken panels.

## Watching the demo's event history

Public RPC endpoints prune old logs, cap block ranges and rate-limit, and
when they do the history panel goes empty rather than erroring. A scheduled
workflow checks it every six hours. When it breaks, the same workflow walks
a list of candidate endpoints, repins the first one that can still serve the
history, verifies that fix with the build, the tests and a fresh probe,
and opens a pull request for a human to merge. If nothing can serve it, it
opens an issue instead.

No model chooses the endpoint and nothing paid is involved: the repair is a
search with a binary oracle, and GitHub's standard runners are free on a
public repository. One optional step asks Gemini's free tier to put the
failure into words for whoever reads the pull request; the loop works the same
without it. `npm run probe` and `npm run repair:dry` run the same code
locally. The design, the kill switch and the limits are in
[docs/modules/rpc-health-loop.md](docs/modules/rpc-health-loop.md).

| Variable | Kind | What it does |
| --- | --- | --- |
| `LOOP_ENABLED` | Actions variable | Set to `false` to stop the repair while leaving the probe running. |
| `GEMINI_API_KEY` | Actions secret | Optional. Lets a model write a plain-language guess at the cause into the pull request or issue. Without it the loop behaves identically and the section is left out. |

## The CV

`/cv` is the CV itself, not a PDF viewer. Printing the page (the
"Print / Save as PDF" button calls `window.print()`; the browser's print dialog
offers "Save as PDF" as a destination) produces the A4 version through the print
stylesheet in `globals.css`. One source, so the screen and paper versions
cannot drift apart.

// The public Sepolia RPC endpoints the demo talks to.
//
// Lives in its own file, with no wagmi import, so the privacy page can name
// the providers without pulling web3 code into a static page.
//
// Pinned on purpose, for two reasons:
//  - public endpoints disagree about eth_getLogs. viem's default Sepolia
//    endpoint rejects ranges over a handful of blocks ("Request exceeds
//    defined limit"), and PublicNode -- pinned first until November 2026 --
//    began answering "pruned history unavailable" once the deployment block
//    fell out of its retention window, which broke the history panel;
//  - the privacy policy names the third parties a visitor's browser talks
//    to. A library upgrade must not be able to change them behind it.
//
// Order matters: the first endpoint is tried first, the others are fallbacks.
// An endpoint earns the first slot by serving logs from the deployment block
// across the whole deployed range in a handful of requests. An endpoint that
// cannot do that still answers the plain reads the rest of the demo makes, so
// it stays in the list as a second opinion rather than being removed.
//
// The array below is rewritten by scripts/repair-rpc.mts when the scheduled
// probe finds the pinned endpoint can no longer serve the history. Edit it by
// hand as freely as any other code -- but keep both marker comments, and keep
// provider names out of the region, because a swap would make them false.
// <endpoints>
export const SEPOLIA_RPC_ENDPOINTS = [
  { provider: "Fire drill (dead endpoint)", url: "https://rpc.fire-drill.invalid" },
  { provider: "Tenderly", url: "https://gateway.tenderly.co/public/sepolia" },
  { provider: "PublicNode", url: "https://ethereum-sepolia-rpc.publicnode.com" },
] as const;
// </endpoints>

/** The endpoint tried first. */
export const SEPOLIA_RPC_URL = SEPOLIA_RPC_ENDPOINTS[0].url;

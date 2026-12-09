// CV content, rebalanced for a fullstack reader: the web work
// stack lead, blockchain follows as depth rather than as the headline.
//
// The portfolio site leads the project list on purpose. It is the only entry
// that is live and operated rather than built and shelved, it is the newest,
// and the reader is already on it. Moving that block changes the order; the
// page renders the list as it is written here.
//
// The employer is named: IMA Life Quantum, which acquired Pharma Integration
// in 2026. The production machine is still described generically — naming the
// employer does not extend to naming the product.

export type SkillGroup = { group: string; items: string[] };

export type CvProject = {
  name: string;
  stack: string;
  bullets: string[];
  href: string;
};

export type CvRole = {
  role: string;
  employer: string;
  period: string;
  /** One line of context shown under the employer, e.g. an acquisition. */
  note?: string;
  bullets: string[];
};

export const cvContent = {
  title: "Fullstack Engineer · Web Applications — Blockchain & Smart Contracts",

  profile: [
    "Automation engineer with 6+ years building mission-critical control software for GMP pharmaceutical production, now moving into fullstack web development. The web work is recent and project-based, but built with the discipline regulated manufacturing demands: tests before deployment, auditable state changes, and design decisions I can defend line by line.",
    "My advantage is domain depth rather than generic tutorials: four shipped full-stack projects — an LLM-powered content pipeline, two rooted in real pharmaceutical traceability problems, and an LLM agent plus an unattended CI loop, both running in production on this site.",
    "How I work came from the machines rather than from a standard. Writing software whose failure carries patient-safety consequences teaches you to assume silent failure before you assume a crash, to prove a change before shipping it, and to keep a person in front of anything irreversible. I build web software the same way because it is the way I know how to build — and the regulatory context behind that habit (21 CFR Part 11, EU Annex 11, ALCOA+) is one I have had to satisfy for real, not read about.",
  ],

  skills: [
    {
      group: "Frontend",
      items: [
        "TypeScript, JavaScript (ES2023)",
        "React 19, Next.js (App Router)",
        "Tailwind CSS, semantic HTML, a11y",
        "TanStack Query, Vite",
      ],
    },
    {
      group: "Backend & Data",
      items: [
        "Node.js, Express, REST APIs",
        "Prisma, SQLite, schema design",
        "Zod validation, typed contracts",
        "LLM integration (Google Gemini)",
      ],
    },
    {
      group: "Testing & Tooling",
      items: [
        "Vitest, Hardhat, Chai/Mocha",
        "Test-driven development",
        "Git, code review, GitHub Actions",
        "ESLint, strict TypeScript",
      ],
    },
    {
      group: "Blockchain & Web3",
      items: [
        "Solidity 0.8.x, OpenZeppelin",
        "CREATE2, storage sharding, bit-packing",
        "wagmi / viem, EIP-1193 wallets",
        "Geth PoA, testnet deployment, Etherscan verification",
      ],
    },
    {
      group: "Agents & Automation",
      items: [
        "Tool use / function calling, bounded agent loops",
        "Scheduled automation in CI, self-verifying before hand-off",
        "Prompt-injection hygiene, least-privilege tool scope",
        "Kill switches, honest alarms, cost per run",
      ],
    },
    {
      group: "Industrial Automation",
      items: [
        "C# / .NET",
        "PLC programming (IEC 61131-3)",
        "OPC UA integration",
        "Robotics, aseptic filling, control systems",
      ],
    },
    {
      group: "Compliance",
      items: [
        "GMP & GAMP 5",
        "FDA 21 CFR Part 11",
        "EU Annex 11, ALCOA+ data integrity",
      ],
    },
  ] satisfies SkillGroup[],

  projects: [
    {
      name: "Portfolio Site — Production Agent & Self-Repairing CI Loop",
      stack: "Next.js · TypeScript · Gemini · GitHub Actions · viem · Vitest",
      href: "https://github.com/pietrobocci/portfolio",
      bullets: [
        "Built a question-answering agent that reads the live Sepolia contract through four tools, with its scope — contract address, chain, ABI, GitHub account — fixed in code rather than passed as parameters, so the model decides whether to call a tool but never what to point it at.",
        "Built a scheduled CI loop that watches the demo's on-chain event history, repins a working RPC endpoint when the current one stops serving it, verifies its own fix against the project's build, tests and a fresh probe, and then opens a pull request — or an issue naming the check that failed. No model on the critical path, and no cost per run.",
        "Chose the failure assertion from the real incident rather than from the happy path: a pruned endpoint answers HTTP 200 with an empty list, so the probe names the oldest certificate on chain and asks whether the endpoint still serves it, instead of checking that the request succeeded.",
        "Proved the repair end to end with three fire drills on a branch, which found five defects — four of them in the verification and reporting rather than in the repair, including a self-check that could never have passed on a clean checkout.",
      ],
    },
    {
      name: "AI Content Enricher — Full-Stack LLM Application",
      stack: "Next.js · React · TypeScript · Prisma/SQLite · Zod · Gemini API",
      href: "https://github.com/pietrobocci/ai-content-enricher",
      bullets: [
        "Built a full-stack application that turns a product photo into structured catalogue content: an LLM generates title, description, tags and category, validated against a strict schema with automatic retry, then reviewed by a human before persistence.",
        "Abstracted the provider behind an interface so the model can be swapped without touching application logic — a decision that paid off when a model was retired mid-project and the replacement was a one-line change.",
        "Wrote 54 tests across schema validation, prompt building, API routes and a live contract test against the provider.",
      ],
    },
    {
      name: "Batch Certify — Hash-Anchored Certification dApp",
      stack: "Solidity · Hardhat · React · TypeScript · wagmi/viem · OpenZeppelin",
      href: "https://github.com/pietrobocci/batch-certify",
      bullets: [
        "Designed and built an end-to-end dApp that anchors SHA-256 fingerprints of pharmaceutical batch records on-chain, keeping proprietary production data off-chain while making tampering independently detectable by any third party.",
        "Implemented role-based issuance with OpenZeppelin AccessControl enforcing separation of duties, revocation that preserves the audit trail instead of deleting records, and custom errors decoded by the frontend.",
        "Wrote a 13-test Hardhat suite covering permissions, duplicate prevention, tampering detection and revocation semantics — negative-path tests included.",
        "Built the React/TypeScript frontend with wagmi/viem: client-side hashing via the Web Crypto API (documents never leave the user's machine), full transaction lifecycle feedback, wallet-less public verification, and a live audit trail reconstructed from on-chain events.",
        "Deployed and source-verified the contract on the Sepolia testnet, with a public demo on this site that anyone can use without a wallet.",
      ],
    },
    {
      name: "Industrial Data Integrity on a Private EVM Chain",
      stack: "Solidity · Geth PoA · C# / OPC UA · Hardhat · Node.js",
      href: "https://github.com/pietrobocci/plc-to-chain-batch-saver",
      bullets: [
        "Architected a pipeline writing per-unit production records from a pharmaceutical filling line (PLC → OPC UA → blockchain), designed for tens of thousands of records per production day.",
        "Reduced storage cost by bit-packing twelve measured fields — timestamps, weights, capping force and 29 quality flags — into a single 192-bit word, one storage slot per unit.",
        "Solved horizontal scaling with CREATE2-based storage sharding: deterministic bucket addresses computed off-chain with no registry lookup, automatic roll-over at capacity.",
        "Migrated a legacy toolchain to Hardhat and authored a 22-test suite that uncovered a production arithmetic underflow in cross-bucket pagination, unreachable through the existing UI and undetected until then.",
      ],
    },
  ] satisfies CvProject[],

  experience: [
    {
      role: "Senior Automation Engineer | Software Developer",
      employer: "IMA Life Quantum (formerly Pharma Integration)",
      // Non-breaking spaces keep the date range on one line: the employer name
      // is long enough that the line wraps, and it must not wrap inside a date.
      period: "Apr\u00a02020\u00a0–\u00a0present",
      note: "Joined Pharma Integration in April 2020 as Senior Mechatronics Automation Engineer; part of IMA Life Quantum since August 2026, following its acquisition of the company.",
      bullets: [
        "Co-developed, as one of a two-person team, the PLC software behind the first gloveless, humanless robotic aseptic filling platform — a next-generation system setting a new industry standard for sterile pharmaceutical production.",
        "Defined and implemented core process logic, designing modular and reliable control architectures for mission-critical manufacturing where a software defect carries patient-safety and regulatory consequences.",
        "Worked across mechanical, process and electrical teams to drive system integration, and contributed to automation strategy and optimisation across departments.",
        "Led all FAT and SAT phases on-site, supervising process operations and interfacing directly with international pharmaceutical clients through to acceptance.",
        "Delivered software within GMP / GAMP 5 constraints, applying 21 CFR Part 11 and Annex 11 requirements for audit trails, traceability and data integrity.",
      ],
    },
  ] satisfies CvRole[],

  education: [
    {
      year: "2016",
      title: "Technical Diploma in Computer Science",
      school: 'I.T.I.S. "Tito Sarrocchi", Siena',
    },
  ],

  languages: ["Italian — native", "English — professional working proficiency"],
} as const;

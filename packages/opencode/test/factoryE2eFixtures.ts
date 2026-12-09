import { afterEach, expect, setDefaultTimeout } from "bun:test"
import { CHECKOUT_ONLY_RULE } from "@makina/core/roleCheckoutOnly.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { ACTIONS_PAST_THE_ROLE_SESSION } from "@makina/core/verification.ts"

export function registerFactoryE2eHooks(): void {
  setDefaultTimeout(E2E_TEST_TIMEOUT_MS)
  afterEach(async () => {
    await removeFixtures(roots.splice(0))
  })
}

export const mergeModule = await import("@makina/core/gitMerge.ts")

export const repoModule = await import("@makina/core/gitRepository.ts")

export const statusModule = await import("@makina/core/gitStatus.ts")

/**
 * Every scenario runs real Git worktrees, merges and gates, which take several
 * seconds and far longer under a loaded host; bun's 5 s default fails them on
 * wall-clock time, not on behavior. Each test stays bounded by this cap.
 */
export const E2E_TEST_TIMEOUT_MS = 60_000

/** The checkpoint module itself, so a test can wrap the run lock it hands out. */
export const checkpointModule = await import("@makina/core/checkpoint.ts")

export const checkpointLockModule = await import("@makina/core/checkpointLock.ts")

export const TASK_HEADING_PATTERN = /# Task (?<task>010\d-\S+)/u

export const CHECKOUT_PATTERN = /checkout: (?<checkout>\S+)/u

export const TASK_WORKTREE_PATTERN = /task worktree: (?<worktree>\S+)/u

export const CHECKOUT_PUNCTUATION = /\.$/u

export const REVIEW_CHECKOUT =
  /review checkout pinned to the reviewed plan branch: (?<checkout>\S+)/u

/** Any chat milestone that announces how many approved gates are about to run. */
export const GATE_COUNT_ANNOUNCEMENT = /running \d+ approved/u

export const FACTORY_TEST_TIMEOUT_MS = 180_000

/** How long a sibling review may stay in flight after a batch failure before the test gives up. */
export const SIBLING_ABORT_DEADLINE_MS = 10_000

/** The role sessions a two-task run creates: a developer and a reviewer per task. */
export const EXPECTED_SESSION_OPERATIONS = 4

export const CANCELLATION_POLL_INTERVAL_MS = 150

export const PLAN_RECORD_PATH = "docs/plans/0001-add-math-module"

export const DEFAULT_DEVELOPER_ATTEMPTS = 4

export const DEFAULT_INTEGRATION_REVIEW_ROUNDS = 3

export const REPEATED_GATE_ATTEMPTS_WITH_ARCHITECT = 3

export const REVIEWS_WITH_ONE_LOST_SESSION = 3

/** One amendment call plus its in-call replacements, all lost, before the round restarts. */
export const AMENDMENT_SESSIONS_BEFORE_ROUND_RESTART = 4

/** Task-level lost-session restarts every stage of a task shares. */
export const ROLE_SESSION_RECOVERY_BUDGET = 3

/** In-call replacements of one integration-scope session (`MAX_SCOPE_SESSION_RESTARTS`). */
export const SCOPE_SESSION_RESTARTS = 3

export const LONG_FAILURE_DETAILS = 4500

export const HOURS_LONG_PROOF_MS = 28_800_000

/** Directory modes that make a checkpoint save fail, then restore it. */
export const READ_ONLY_DIRECTORY_MODE = 0o555

export const WRITABLE_DIRECTORY_MODE = 0o755

/** The witness preflight's opening milestone; its absence proves no witness ran. */
export const PREFLIGHT_MILESTONE = "validating the plan, saved baseline"

export const WHITESPACE_CHECK = {
  name: "whitespace",
  command: "git diff --check",
  scope: "task" as const,
}

export const INTEGRATION_SCOPE_ID = /Scope: (?<id>[a-f0-9]{64});/u

export const REVIEW_ID_PATTERN = /"review_id":"(?<id>[a-f0-9]{64})"/u

export const INTEGRATION_REVIEW_SESSIONS_AFTER_REJECTION = 3

export const BOUNDED_REVIEW_PREFIX = "You are the integration reviewer for a host-partitioned"

export const BOUNDED_BATCH_NUMBER = /; batch (?<batch>\d+)\/(?<total>\d+);/u

export const EXHAUSTIVE_BATCHES = /; (?<count>\d+) exhaustive batches;/u

export const FIX_EVIDENCE_MANIFEST = /preserved losslessly in (?<path>.+?manifest\.json)/u

export const AUTHORIZATION_PATH = /append one entry to the authorization record at (?<path>\S+)/u

/** A host "Task <id> failed" milestone, after any activity banner line. */
export const TASK_FAILED_MILESTONE = /(?:^|\n)Task \S+ failed: /u

/** The host's task failure log line, after the admitted run's plan prefix. */
export const TASK_FAILED_LOG = /^Factory \S+: task \S+: failed — /u

/** The prefix the admitted fixture run's log puts on every line it writes. */
export const RUN_LOG = "Factory 0001-add-math-module: "

export const roots: string[] = []

export const MATHMOD_TS = `export function add(a: number, b: number): number {
  return a + b
}

export function multiply(a: number, b: number): number {
  return a * b
}
`

export const MATHOPS_TS = `export function negate(a: number): number {
  return -a
}
`

export const VERIFY_MATHMOD = `import { add, multiply } from "../src/mathmod.ts"

if (add(2, 3) !== 5) {
  console.error("add is wrong")
  process.exit(1)
}
if (multiply(2, 3) !== 6) {
  console.error("multiply is wrong")
  process.exit(1)
}
console.log("mathmod verified")
`

export const VERIFY_MATHOPS = `import { negate } from "../src/mathops.ts"

if (negate(5) !== -5) {
  console.error("negate is wrong")
  process.exit(1)
}
console.log("mathops verified")
`

/** Each packet's approved proof, which its legacy execution witness must execute. */
/** Opening of the host's one corrective turn for a refused plan amendment. */
export const AMENDMENT_CORRECTION_PREFIX = "The host refused your plan amendment"

export const PACKET_PROOF_LINE = 'checks: [{name: whitespace, command: "git diff --check"}]\n'

export const TASK_0101 = `---
id: add-math-functions
title: "Add math functions to mathmod"
workstream: "0001"
kind: task
depends_on: []
gated: false
touches:
  - src/mathmod.ts
  - .gate-magic
status: todo
merged_as: ""
${PACKET_PROOF_LINE}---
# Add math functions to mathmod

**Steps:**
1. Create \`src/mathmod.ts\` exporting \`add(a, b)\` and \`multiply(a, b)\`.

- **Done when:** \`bun run checks/verify-mathmod.ts\` exits 0 proving \`add(2, 3) === 5\` and \`multiply(2, 3) === 6\`. [INV-1]
`

export const TASK_0102 = `---
id: add-negate-function
title: "Add negate() to mathops"
workstream: "0001"
kind: task
depends_on: [add-math-functions]
gated: false
touches:
  - src/mathops.ts
status: todo
merged_as: ""
${PACKET_PROOF_LINE}---
# Add negate() to mathops

**Steps:**
1. Create \`src/mathops.ts\` exporting \`negate(a)\`.

- **Done when:** \`bun run checks/verify-mathops.ts\` exits 0 proving \`negate(5) === -5\`. [INV-2]
`

/** Two independent tasks — a plan shape that lets workers run in parallel. */
export const TASK_0102_INDEPENDENT = TASK_0102.replace(
  "depends_on: [add-math-functions]",
  "depends_on: []",
)

export const PLAN_ARCHITECTURE =
  "# Architecture\n\n## Invariants\n\n| id | invariant | guards | enforced at |\n|---|---|---|---|\n| INV-1 | mathmod functions return correct integers | `export function add(`, `export function multiply(` | checks/verify-mathmod.ts |\n| INV-2 | mathops negate returns the negation | `export function negate(` | checks/verify-mathops.ts |\n\n## State\n\nNone — nothing.\n\n## Untrusted inputs\n\nNone — nothing.\n"

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/** All roles configured: every work turn delegates to its configured subagent model. */
/** Read-only architects verify like architects but every side effect is denied after the allow. */
export const READ_ONLY_ARCHITECT_RULES = [
  { action: "*", resource: "*", effect: "allow" },
  ...[
    "edit",
    ...ACTIONS_PAST_THE_ROLE_SESSION,
    "makina_implement",
    "makina_repair",
    "makina_repair_feedback",
    "makina_plan",
    "makina_config",
    "makina_watch",
  ].map((action) => ({ action, resource: "*", effect: "deny" as const })),
]

/** Saved tool outputs, the one tree OpenCode lets a checkout-only role read outside its checkout, and all below it. */
export const TOOL_OUTPUT_GLOBS = [
  /\/opencode\/tool-output$/u,
  /\/opencode\/tool-output\/\*$/u,
  /\/opencode\/tool-output\/\*\*$/u,
]

/** The checkout-only rules a confined role ends with, as OpenCode receives them. */
export const HOST_CHECKOUT_ONLY_RULES = [
  CHECKOUT_ONLY_RULE,
  ...TOOL_OUTPUT_GLOBS.map((glob) => ({
    action: "external_directory",
    resource: expect.stringMatching(glob),
    effect: "allow",
  })),
]

/** Integration reviewers: read-only architects that reach nothing outside their checkout but saved tool outputs. */
export const INTEGRATION_REVIEWER_RULES = [
  ...READ_ONLY_ARCHITECT_RULES,
  ...HOST_CHECKOUT_ONLY_RULES,
]

/** Implementing architects keep edit and verification authority but never reach past their own session or start nested lifecycle runs. */
export const IMPLEMENTING_ARCHITECT_RULES = [
  { action: "*", resource: "*", effect: "allow" },
  ...[
    ...ACTIONS_PAST_THE_ROLE_SESSION,
    "makina_implement",
    "makina_repair",
    "makina_repair_feedback",
    "makina_plan",
    "makina_watch",
  ].map((action) => ({ action, resource: "*", effect: "deny" as const })),
  ...HOST_CHECKOUT_ONLY_RULES,
]

export const MODELS_ALL = `base_branch = "main"\nconcurrency = 1\n\n[models]\nspawn = true\norchestrator = "test/orchestrator-model"\ndeveloper = "test/dev-model"\nreviewer = "test/rev-model"\narchitect = "test/arch-model"\n\n[[gates]]\nname = "unit"\nscope = "task"\ncommand = "bun run checks/verify-mathmod.ts"\n`

/** One role override: the other roles inherit the selected main-chat model. */
export const MODELS_REVIEWER_ONLY = `base_branch = "main"\nconcurrency = 1\n\n[models]\nspawn = true\nreviewer = "test/rev-model"\n\n[[gates]]\nname = "unit"\nscope = "task"\ncommand = "bun run checks/verify-mathmod.ts"\n`

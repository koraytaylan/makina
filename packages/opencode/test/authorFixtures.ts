import { afterEach, beforeEach } from "bun:test"
import { mkdir, realpath, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { draftsDir } from "@makina/core/drafts.ts"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { assignEnv, captureEnv } from "@makina/core/test/env.ts"
import {
  initTestRepository,
  removeFixtures,
  scratchDirectories,
} from "@makina/core/test/execution.ts"
import { retainingSessionApi } from "./sessionApi.ts"

async function buildFixtureRepo(name: string, track: (path: string) => void): Promise<string> {
  const root = join(fixtureScratchRoot(), `makina-author-${name}-${crypto.randomUUID()}`)
  track(root)
  await mkdir(join(root, "docs", "plans"), { recursive: true })
  await writeFile(
    join(root, "README.md"),
    "# mathmod\n\n## Quality gates\n\n- `bun run checks/verify-mathmod.ts` must pass (exit 0).\n",
  )
  await mkdir(join(root, "checks"), { recursive: true })
  await writeFile(
    join(root, "checks", "verify-mathmod.ts"),
    `import { add } from "../src/mathmod.ts"\nif (add(2, 3) !== 5) process.exit(1)\n`,
  )
  // An existing plan to exercise numbering.
  const existing = join(root, "docs", "plans", "0003-existing-thing")
  await mkdir(join(existing, "tasks"), { recursive: true })
  await writeFile(
    join(existing, "PLAN.md"),
    "---\ntoolchains: [bun, git]\nobjective: existing thing\n---\n# scope\n",
  )
  await writeFile(join(existing, "ARCHITECTURE.md"), ARCHITECTURE)
  await writeFile(join(existing, "STATUS.md"), "# status\n")
  await writeFile(
    join(existing, "tasks", "0101-thing.md"),
    `---\nid: thing\ntitle: "T"\nworkstream: "0001"\nkind: task\ndepends_on: []\ngated: false\ntouches:\n  - src/thing.ts\nstatus: done\nmerged_as: "abc"\n---\n# T\n\n**Steps:**\n1. s\n\n- **Done when:** \`bun run x\` exits 0. [INV-1]\n`,
  )
  await initTestRepository(root)
  await commitAll(root, "chore: test repo")
  return root
}

export const AUTHORING_TEST_TIMEOUT_MS = 60_000
export const EXECUTABLE_HOOK_MODE = 0o755
/** Readable and listable but not writable: removing the directory's entries fails. */
export const READ_ONLY_DIRECTORY_MODE = 0o555
/** Owner-writable directory mode restored after a read-only test fixture. */
export const WRITABLE_DIRECTORY_MODE = 0o755

/**
 * Registers the per-file lifecycle hooks and returns the repository and staging
 * fixtures. Call it at a test file's top level: it registers hooks in that file's scope,
 * so no module-level state is shared between test files.
 */
export function registerAuthorFixtures() {
  const roots: string[] = []
  let stagingBases: string[] = []
  const restoreEnv = captureEnv(["MAKINA_DRAFTS_DIR", "XDG_STATE_HOME"])
  const scratch = scratchDirectories("author-state-")
  let stateHome = ""

  // Planning worktrees and records live under a private state home, never the user's.
  // Resolved so worktree path checks hold behind a symlinked cache root.
  beforeEach(async () => {
    stateHome = await realpath(await scratch())
    assignEnv("XDG_STATE_HOME", stateHome)
  })

  afterEach(async () => {
    await removeFixtures([...roots.splice(0), stateHome])
    await Promise.all(stagingBases.map((base) => rm(base, { recursive: true, force: true })))
    stagingBases = []
    restoreEnv()
  })

  /** Point draft staging at a disposable directory for one test. */
  function stagingFor(): void {
    const base = join(fixtureScratchRoot(), `makina-drafts-${crypto.randomUUID()}`)
    stagingBases.push(base)
    assignEnv("MAKINA_DRAFTS_DIR", base)
  }

  /** Record a path that the file-level cleanup removes after the test. */
  function track(path: string): void {
    roots.push(path)
  }

  return { buildRepo: (name: string) => buildFixtureRepo(name, track), stagingFor, track }
}

/** The message of an approval refusal, which is thrown rather than reported as success. */
export async function refusal(approval: Promise<string>): Promise<string> {
  try {
    await approval
  } catch (error) {
    return (error as Error).message
  }
  throw new Error("approval was expected to be refused")
}

export const ARCHITECTURE = `# Architecture

## Invariants

| id | invariant | guards | enforced at |
|---|---|---|---|
| INV-1 | mathmod functions return correct integers | \`export function add(\` | checks/verify-mathmod.ts |

## State

None — nothing.

## Untrusted inputs

None — nothing.
`

export const TASK_0101 = `---
id: add-math-functions
title: "Add math functions to mathmod"
workstream: "0001"
kind: task
depends_on: []
gated: false
touches:
  - src/mathmod.ts
status: todo
merged_as: ""
---
# Add math functions to mathmod

**Steps:**
1. Create \`src/mathmod.ts\` exporting \`add(a, b)\`.

- **Done when:** \`bun run checks/verify-mathmod.ts\` exits 0 proving \`add(2, 3) === 5\`. [INV-1]
`

/** Stage a contract-valid draft in the staging area, without any session. */
export async function stageDraft(root: string, name: string): Promise<string> {
  const dir = join(draftsDir(root), name)
  await mkdir(join(dir, "tasks"), { recursive: true })
  await writeFile(
    join(dir, "PLAN.md"),
    "---\ntoolchains: [bun, git]\nobjective: Add math functions\n---\n# Add math functions\n",
  )
  await writeFile(join(dir, "ARCHITECTURE.md"), ARCHITECTURE)
  await writeFile(
    join(dir, "STATUS.md"),
    `# Plan ${name} — status\n\n| Run state | Tasks |\n|---|---|\n| Not started | 0/1 |\n`,
  )
  await writeFile(join(dir, "tasks", "0101-add-math-functions.md"), TASK_0101)
  return dir
}

/**
 * Declare one baseline preflight check, run in the proof window, on a staged draft;
 * `frontMatter` lines are added to its plan front matter.
 */
export async function declarePreflight(
  draft: string,
  command: string,
  frontMatter = "",
): Promise<void> {
  await writeFile(
    join(draft, "PLAN.md"),
    `---\ntoolchains: [bun, git]\nobjective: Add math functions\n${frontMatter}preflight_checks: [{name: baseline, command: ${JSON.stringify(command)}}]\n---\n# Plan\n`,
  )
  await writeFile(
    join(draft, "ARCHITECTURE.md"),
    `${ARCHITECTURE}\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n| add-math-functions | Existing baseline | Baseline is readable | baseline |\n`,
  )
}

/**
 * A session fake for the main-chat handoff: `create` rejects because planning never
 * spawns a session, and `seen` records the last admitted prompt.
 */
export function fakeAuthorApi(root: string, onPrompt?: (prompt: string) => Promise<void>) {
  const seen = { prompt: "", [SESSION_ID_FIELD]: "", delivery: undefined as unknown }
  const api = retainingSessionApi(root, {
    create: () => Promise.reject(new Error("must not spawn a session")),
    prompt: async (input) => {
      seen.prompt = String(input.text ?? "")
      seen.sessionID = String(input.sessionID ?? "")
      seen.delivery = input.delivery
      await onPrompt?.(seen.prompt)
      return {}
    },
  })
  return { api, seen }
}

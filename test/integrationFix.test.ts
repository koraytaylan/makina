import { afterAll, expect, test } from "bun:test"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { planBranchName } from "../src/checkpoint.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { type FactoryDeps, MAX_SCOPE_SESSION_RESTARTS } from "../src/factoryContext.ts"
import { currentBranch, gitOk, revParse } from "../src/git.ts"
import { integrationFix } from "../src/integrationFix.ts"
import { isSessionLostError, type SessionApi, SessionLostError } from "../src/sessions.ts"
import type { Plan } from "../src/types.ts"
import { removeFixtures } from "./execution.ts"

const SLUG = "01-fix"
const PLAN = "docs/plans/01-fix"
/** The branch a misbehaving fixer switches the integration checkout to. */
const STRAY_BRANCH = "stray-fix"

const repositories: string[] = []

afterAll(async () => {
  await removeFixtures(repositories.splice(0))
})

/** A committed integration checkout on the run's owned plan branch. */
async function integrationCheckout(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "makina-integration-fix-"))
  repositories.push(root)
  await mkdir(join(root, PLAN), { recursive: true })
  await writeFile(join(root, ".gitignore"), ".makina/\n")
  await writeFile(join(root, PLAN, "PLAN.md"), "# Plan\n")
  await gitOk(root, ["init", "--quiet", `--initial-branch=${planBranchName(SLUG)}`])
  await gitOk(root, ["config", "user.email", "test@example.invalid"])
  await gitOk(root, ["config", "user.name", "Test"])
  await gitOk(root, ["config", "commit.gpgsign", "false"])
  await gitOk(root, ["add", "-A"])
  await gitOk(root, ["commit", "--quiet", "-m", "chore: plan branch"])
  return root
}

/**
 * A fixer whose first turn switches the checkout off the plan branch, and
 * whose every session is then lost, so the in-call restarts are exhausted.
 */
function strayLostFixerApi(worktree: string, prompts: string[]): SessionApi {
  return {
    create: () => Promise.resolve({ id: `fixer-${prompts.length}` }),
    get: () => Promise.resolve({ location: { directory: worktree } }),
    move: () => Promise.resolve(),
    environment: () => Promise.resolve(),
    remove: () => Promise.reject(new Error("must retain transcripts")),
    prompt: async (input) => {
      prompts.push(input.sessionID)
      if (prompts.length === 1) await gitOk(worktree, ["checkout", "--quiet", "-b", STRAY_BRANCH])
      throw new SessionLostError(`role session ${input.sessionID} no longer exists`)
    },
    wait: () => Promise.resolve(),
    context: () => Promise.resolve([]),
    synthetic: () => Promise.resolve(),
    update: () => Promise.resolve(),
    interrupt: () => Promise.resolve(),
  }
}

test("a lost fixer that also left the plan branch fails as a boundary violation, never a restartable loss", async () => {
  const root = await integrationCheckout()
  const head = await revParse(root, "HEAD")
  const config = parseFactoryConfig('base_branch = "main"\n')
  config.models.architect = "provider/architect"
  const prompts: string[] = []
  const logs: string[] = []
  const deps: FactoryDeps = {
    api: strayLostFixerApi(root, prompts),
    root,
    plan: { slug: SLUG, relPath: PLAN, tasks: [] } as unknown as Plan,
    config,
    invokingSessionID: "main",
    log: (line) => logs.push(line),
  }
  const failure = await integrationFix(deps, {
    integrationWorktree: root,
    findings: [{ title: "broken export", severity: "blocker", file: "src/x.ts" }],
    round: 1,
  }).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(AggregateError)
  const [violation, loss] = (failure as AggregateError).errors
  expect(String(violation)).toContain(
    `is on branch ${STRAY_BRANCH}, not its owned branch ${planBranchName(SLUG)}; refusing to commit integration fixes`,
  )
  expect(loss).toBeInstanceOf(SessionLostError)
  expect((failure as AggregateError).message).toContain("the fixer session had also ended")
  // The loss is carried only in `errors`, so the round is never restarted as a lost session.
  expect(isSessionLostError(failure)).toBe(false)
  // Every in-call restart was spent before the boundary was judged, and nothing was committed.
  expect(prompts).toHaveLength(MAX_SCOPE_SESSION_RESTARTS + 1)
  expect(await currentBranch(root)).toBe(STRAY_BRANCH)
  expect(await revParse(root, "HEAD")).toBe(head)
})

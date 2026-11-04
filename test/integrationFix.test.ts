import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { planBranchName } from "../src/checkpoint.ts"
import { MAX_SCOPE_SESSION_RESTARTS } from "../src/factoryArchitect.ts"
import { gitOk } from "../src/git.ts"
import { currentBranch, revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { integrationFix } from "../src/integrationFix.ts"
import { isSessionLostError } from "../src/sessionFailure.ts"
import { SessionLostError } from "../src/sessionLostError.ts"
import type { SessionApi } from "../src/sessions.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { architectScopeDeps } from "./planFixture.ts"
import { retainingSessionApi } from "./sessionApi.ts"

const SLUG = "01-fix"
const PLAN = "docs/plans/01-fix"
/** The branch a misbehaving fixer switches the integration checkout to. */
const STRAY_BRANCH = "stray-fix"

const scratch = scratchDirectories("makina-integration-fix-")

/** A committed integration checkout on the run's owned plan branch. */
async function integrationCheckout(): Promise<string> {
  const root = await scratch()
  await mkdir(join(root, PLAN), { recursive: true })
  await writeFile(join(root, ".gitignore"), ".makina/\n")
  await writeFile(join(root, PLAN, "PLAN.md"), "# Plan\n")
  await initTestRepository(root, planBranchName(SLUG))
  await commitAll(root, "chore: plan branch")
  return root
}

/**
 * A fixer whose first turn switches the checkout off the plan branch, and
 * whose every session is then lost, so the in-call restarts are exhausted.
 */
function strayLostFixerApi(worktree: string, prompts: string[]): SessionApi {
  return retainingSessionApi(worktree, {
    create: () => Promise.resolve({ id: `fixer-${prompts.length}` }),
    prompt: async (input) => {
      prompts.push(input.sessionID)
      if (prompts.length === 1) {
        await gitOk(worktree, ["checkout", "--quiet", "-b", STRAY_BRANCH])
      }
      throw new SessionLostError(`role session ${input.sessionID} no longer exists`)
    },
  })
}

test("a lost fixer that also left the plan branch fails as a boundary violation, never a restartable loss", async () => {
  const root = await integrationCheckout()
  const head = await revParse(root, "HEAD")
  const prompts: string[] = []
  const deps = architectScopeDeps({
    api: strayLostFixerApi(root, prompts),
    root,
    slug: SLUG,
    relPath: PLAN,
  })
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
  expect((failure as AggregateError).cause).toBe(violation)
  // Every in-call restart was spent before the boundary was judged, and nothing was committed.
  expect(prompts).toHaveLength(MAX_SCOPE_SESSION_RESTARTS + 1)
  expect(await currentBranch(root)).toBe(STRAY_BRANCH)
  expect(await revParse(root, "HEAD")).toBe(head)
})

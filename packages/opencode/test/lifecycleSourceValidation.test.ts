import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { executionBaselineIssues } from "@makina/core/executionBaseline.ts"
import { executionIssue } from "@makina/core/executionContract.ts"
import { runExecutionChecks } from "@makina/core/executionWitness.ts"
import { verifyRepairFeasibility } from "@makina/core/feasibility.ts"
import { gitOk } from "@makina/core/git.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { loadPlan } from "@makina/core/plan.ts"
import { initialPlanningIssues } from "@makina/core/planningValidation.ts"
import { type SharedGitState, sharedGitStateChanges } from "@makina/core/sharedGitState.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import {
  EXPECTED_EXECUTION_ROUTES,
  executionChecks,
  fixture,
  held,
  INITIAL,
  LIFECYCLE_TEST_TIMEOUT_MS,
  lifecycleDirectories,
  manifest,
  REL,
  SCRATCH_BUILD,
  SLUG,
  savedBlocker,
} from "@makina/core/test/lifecycleFixtures.ts"
import { required } from "@makina/core/test/required.ts"
import type { Gate } from "@makina/core/types.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"

afterEach(() => removeFixtures(lifecycleDirectories.splice(0)))

setDefaultTimeout(LIFECYCLE_TEST_TIMEOUT_MS)

test("planning validation with a checkout judges fixtures where the plan record lives", async () => {
  const { root } = await fixture()
  const custom = "plans/custom"
  await mkdir(join(root, "plans"))
  await gitOk(root, ["mv", REL, custom])
  const manifestPath = join(root, custom, "PLAN.md")
  await writeFile(
    manifestPath,
    (await readFile(manifestPath, "utf8")).replaceAll(`${REL}/`, `${custom}/`),
  )
  await commitAll(root, "test: execution contract")
  const plan = await loadPlan(join(root, custom))
  const located = (await initialPlanningIssues(plan, undefined, root)).join("\n")
  expect(located).not.toContain("fixture must use")
  expect((await initialPlanningIssues(plan)).join("\n")).toContain(
    // Without a checkout the authoring default, docs/plans/<slug>/, applies.
    "fixture must use approved docs/plans/custom/execution/ sources",
  )
})

test("baseline audit reports an uninspectable baseline once and honours cancellation", async () => {
  const { root, plan } = await fixture()
  const issues = await executionBaselineIssues(root, plan, {
    baselineRef: "refs/heads/absent",
    integrationBaselineRef: "refs/heads/absent",
  })
  expect(issues).toEqual([
    "execution baseline 'refs/heads/absent' cannot be inspected; no cited source or fixture can be verified",
  ])
  expect(await executionBaselineIssues(root, plan)).toEqual([])
  const controller = new AbortController()
  controller.abort()
  await expect(executionBaselineIssues(root, plan, { signal: controller.signal })).rejects.toThrow()
})

test("replayed architect actions cannot overwrite the preserved implementation under test", async () => {
  const { root } = await fixture()
  const overwrite: Gate = {
    name: "overwrite-proof",
    command: `cp ${REL}/execution/probe.ts tests/bootstrap.test.ts`,
    scope: "task",
  }
  const checks = executionChecks().map((check) => {
    if (check.name === "bootstrap-route") {
      return { ...check, actions: [INITIAL, overwrite] }
    }
    return check
  })
  await manifest(root, checks)
  await savedBlocker(root)
  const failure = verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR })
  await expect(failure).rejects.toThrow(
    `Original plan blocker 'bootstrap' (branch makina/${SLUG}/bootstrap): Replay action changed the preserved implementation: tests/bootstrap.test.ts`,
  )
})

test("fixtures and actions cannot replace the baseline bytes a constraint proves", async () => {
  const { root } = await fixture()
  const source = `${REL}/execution/probe.ts`
  const constrained = (actions: Gate[]) =>
    executionChecks().map((check) => {
      let choice7: Partial<{ actions: Gate[] }>
      if (check.name === "bootstrap-route") {
        choice7 = { actions: [INITIAL, ...actions] }
      } else {
        choice7 = {}
      }
      return {
        ...check,
        ...choice7,
        constraints: check.tasks.map((task) => ({
          task,
          name: "dependency-api-and-runner",
          sources: [source],
          checks: [{ name: "baseline-sample", command: check.command }],
        })),
      }
    })
  const rewrite: Gate = {
    name: "rewrite-source",
    command: `printf '//' >> ${source}`,
    scope: "task",
  }
  const plan = await manifest(root, constrained([rewrite]))
  await expect(runExecutionChecks(root, plan, () => undefined)).rejects.toThrow(
    `changed constraint sources before they were proven: ${source}`,
  )
  const seeded = required(plan.executionChecks, "plan executionChecks").map((check) => {
    if (check.name === "bootstrap-route") {
      return {
        ...check,
        actions: [INITIAL],
        constraints: required(check.constraints, "check constraints").map((constraint) => ({
          ...constraint,
          sources: ["tests/bootstrap.test.ts"],
        })),
      }
    }
    return check
  })
  expect(executionIssue({ ...plan, executionChecks: seeded })).toContain(
    "fixture target 'tests/bootstrap.test.ts' is a constraint source",
  )
})

test("constraint gates prove the verified bytes before the witness command may rewrite them", async () => {
  const { root } = await fixture()
  const source = "src/api.ts"
  await mkdir(join(root, "src"))
  await writeFile(join(root, source), "export const api = 1\n")
  const checks = executionChecks().map((check) => {
    let choice8: Partial<{ command: string }>
    if (check.name === "bootstrap-route") {
      choice8 = { command: `${check.command} && printf '//' >> ${source}` }
    } else {
      choice8 = {}
    }
    return {
      ...check,
      ...choice8,
      constraints: check.tasks.map((task) => ({
        task,
        name: "api-bytes",
        sources: [source],
        checks: [{ name: "baseline-bytes", command: `git diff --quiet HEAD -- ${source}` }],
      })),
    }
  })
  const plan = await manifest(root, checks)
  const evidence = await runExecutionChecks(root, plan, () => undefined)
  expect(evidence).toHaveLength(EXPECTED_EXECUTION_ROUTES)
})

test("an action cannot hide a constraint source rewrite behind eol normalization", async () => {
  const { root } = await fixture()
  const source = "src/api.ts"
  await mkdir(join(root, "src"))
  await writeFile(join(root, source), "export const api = 1\n")
  await gitOk(root, ["config", "core.autocrlf", "input"])
  const rewrite: Gate = {
    name: "crlf-rewrite",
    command: `printf 'export const api = 1\\r\\n' > ${source}`,
    scope: "task",
  }
  const checks = executionChecks().map((check) => {
    let choice9: Partial<{ actions: Gate[] }>
    if (check.name === "bootstrap-route") {
      choice9 = { actions: [INITIAL, rewrite] }
    } else {
      choice9 = {}
    }
    return {
      ...check,
      ...choice9,
      constraints: check.tasks.map((task) => ({
        task,
        name: "api-bytes",
        sources: [source],
        checks: [{ name: "baseline-sample", command: check.command }],
      })),
    }
  })
  const plan = await manifest(root, checks)
  await expect(runExecutionChecks(root, plan, () => undefined)).rejects.toThrow(
    `changed constraint sources before they were proven: ${source}`,
  )
})

test("shared Git state comparison ignores only host-owned and checked-out branches", () => {
  const state = (refs: Record<string, string>, checkedOut: string[] = []): SharedGitState => ({
    refs: new Map(Object.entries(refs)),
    worktrees: new Map(checkedOut.map((branch) => [`/worktrees/${branch}`, held(branch)])),
    control: "control",
  })
  const before = state({ "refs/heads/main": "a", "refs/heads/feature": "a", "refs/tags/v": "a" }, [
    "refs/heads/main",
    "refs/heads/makina/x/task",
  ])
  const hostOnly = state(
    {
      "refs/heads/main": "b",
      "refs/heads/feature": "a",
      "refs/tags/v": "a",
      "refs/heads/makina/x/task": "c",
      "refs/heads/plan/x": "c",
      "refs/heads/plans/slug": "c",
    },
    ["refs/heads/main"],
  )
  // The guarded checkout is unrelated to every listed worktree.
  const guarded = "/witness"
  expect(sharedGitStateChanges(before, hostOnly, guarded, SCRATCH_BUILD)).toEqual([])
  const witness = state({ "refs/heads/main": "a", "refs/heads/feature": "b", "refs/stash": "s" })
  expect(
    sharedGitStateChanges(before, { ...witness, control: "edited" }, guarded, SCRATCH_BUILD),
  ).toEqual([
    "ref refs/heads/feature",
    "ref refs/stash",
    "ref refs/tags/v",
    "removed worktree /worktrees/refs/heads/main",
    "repository config, hooks, info, object alternates or shallow state",
  ])
})

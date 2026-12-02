import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  loadCheckpoint,
  planBranchName,
  registeredTask,
  saveCheckpoint,
  slugDir,
} from "@makina/core/checkpoint.ts"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { executionIssue } from "@makina/core/executionContract.ts"
import { runExecutionChecks } from "@makina/core/executionWitness.ts"
import { MERGED_AS_KEY } from "@makina/core/externalKeys.ts"
import { verifyRepairFeasibility } from "@makina/core/feasibility.ts"
import { runGates } from "@makina/core/gates.ts"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { noop } from "@makina/core/noop.ts"
import { loadPlan } from "@makina/core/plan.ts"
import { withFrontmatter } from "@makina/core/planFrontmatter.ts"
import { verifiedExecutionBaseline } from "@makina/core/recoverAdmission.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import {
  executionChecks,
  fixture,
  LIFECYCLE_TEST_TIMEOUT_MS,
  lifecycleDirectories,
  manifest,
  PREFLIGHT_EVIDENCE,
  REL,
  SLUG,
} from "@makina/core/test/lifecycleFixtures.ts"
import { required } from "@makina/core/test/required.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"

afterEach(() => removeFixtures(lifecycleDirectories.splice(0)))

setDefaultTimeout(LIFECYCLE_TEST_TIMEOUT_MS)

function integrationBaselineCheck(check: ReturnType<typeof executionChecks>[number]) {
  return {
    ...check,
    command: `bun ${REL}/integration-baseline.ts`,
    constraints: [
      {
        task: "$integration",
        name: "baseline-route",
        sources: [`${REL}/integration-baseline.ts`],
        checks: [{ name: "baseline", command: `bun ${REL}/integration-baseline.ts` }],
      },
    ],
  }
}

async function acceptedBaseline() {
  const { root } = await fixture()
  await writeFile(
    join(root, REL, "integration-baseline.ts"),
    `if (await Bun.file('scripts/check-integration.ts').exists()) throw new Error('integration runner is still pending'); console.log('approved integration baseline verified');`,
  )
  await writeFile(
    join(root, REL, "constraints.ts"),
    `import { ready } from 'fixture-dependency'; if (ready !== 42) throw new Error('dependency contract mismatch'); if (await Bun.file('accepted-contract.txt').text() !== 'accepted prerequisite') throw new Error('missing accepted prerequisite');`,
  )
  const packetPath = join(root, REL, "tasks/0102-consumer.md")
  await writeFile(
    packetPath,
    withFrontmatter(await readFile(packetPath, "utf8"), {
      checks: JSON.stringify([
        { name: "future-product", command: "bun scripts/not-yet-implemented.ts" },
      ]),
    }),
  )
  const checks = executionChecks().map((check) => {
    if (check.tasks.includes("bootstrap")) {
      return { ...check, operations: undefined }
    }
    if (check.tasks.includes("$integration")) {
      return integrationBaselineCheck(check)
    }
    return {
      ...check,
      command: `bun ${REL}/constraints.ts`,
      fixtures: check.fixtures.filter(
        (entry) => !(entry.target.includes("probe.test") || entry.target.includes("consumer.test")),
      ),
      constraints: [
        {
          task: check.tasks[0],
          name: "dependency-and-prerequisite-contract",
          sources: [`${REL}/constraints.ts`, "accepted-contract.txt"],
          checks: [{ name: "contract", command: `bun ${REL}/constraints.ts` }],
        },
      ],
    }
  })
  const plan = await manifest(root, checks)
  await writeFile(
    join(root, REL, "PLAN.md"),
    withFrontmatter(await readFile(join(root, REL, "PLAN.md"), "utf8"), {
      checks: JSON.stringify([
        { name: "future-integration", command: "bun scripts/not-yet-integrated.ts" },
      ]),
    }),
  )
  await commitAll(root, "test: execution contract")
  const path = await acceptBootstrap(root)
  const publishedPlan = await loadPlan(plan.dir)
  publishedPlan.relPath = REL
  return { root, path, plan: publishedPlan }
}

async function acceptBootstrap(root: string): Promise<string> {
  const base = await revParse(root, "HEAD")
  const path = join(slugDir(root, SLUG), "wt/plan")
  const branch = planBranchName(SLUG)
  await gitOk(root, ["worktree", "add", "-b", branch, path])
  await mkdir(join(path, "scripts"), { recursive: true })
  await writeFile(join(path, "scripts/check-integration.ts"), "// Accepted integration runner\n")
  await writeFile(join(path, "accepted-contract.txt"), "accepted prerequisite")
  await commitAll(path, "test: execution contract")
  const landingOid = await revParse(path, "HEAD")
  const acceptedPacket = join(path, REL, "tasks/0101-bootstrap.md")
  await writeFile(
    acceptedPacket,
    withFrontmatter(await readFile(acceptedPacket, "utf8"), {
      status: "done",
      [MERGED_AS_KEY]: landingOid,
    }),
  )
  await commitAll(path, "test: execution contract")
  await saveCheckpoint(root, {
    slug: SLUG,
    planDir: REL,
    baseBranch: "main",
    base,
    phase: "failed",
    planBranch: branch,
    integrationWorktree: path,
    startedAt: 0,
    updatedAt: 0,
    tasks: {
      bootstrap: { ...registeredTask(), stage: "done", landingOid },
    },
  })
  return path
}

test("saved readiness excludes verified accepted tasks and uses integration code without publishing completion", async () => {
  const { root, path, plan } = await acceptedBaseline()
  const checkpoint = await loadCheckpoint(root, SLUG)
  const published = await readFile(join(root, REL, "tasks/0101-bootstrap.md"), "utf8")
  const baseline = await verifiedExecutionBaseline(
    root,
    plan,
    parseFactoryConfig('base_branch="main"'),
    noop,
  )
  expect(
    baseline.plan.tasks.filter((task) => task.status !== "done").map((task) => task.id),
  ).toEqual(["consumer"])
  expect(baseline.ref).toBe(await revParse(path, "HEAD"))
  expect(baseline.approvalRef).toBe(await revParse(root, "HEAD"))
  const proof = await verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR })
  expect(proof).toHaveLength(PREFLIGHT_EVIDENCE + 2)
  expect(proof.join("\n")).toContain("approved integration baseline verified")
  expect(proof.join("\n")).not.toContain("Execution 'bootstrap-route'")
  expect(await Bun.file(join(root, "accepted-contract.txt")).exists()).toBe(false)
  expect(await readFile(join(root, REL, "tasks/0101-bootstrap.md"), "utf8")).toBe(published)
  expect(await loadCheckpoint(root, SLUG)).toEqual(checkpoint)
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
})

test("integration feasibility stays on the approved baseline while pending task witnesses use accepted prerequisite code", async () => {
  const { root, path, plan } = await acceptedBaseline()
  const baseline = await verifiedExecutionBaseline(
    root,
    plan,
    parseFactoryConfig('base_branch="main"'),
    noop,
  )
  // The old single-ref route incorrectly ran a baseline-only absence assertion on completed code.
  await expect(
    runExecutionChecks(root, baseline.plan, () => undefined, { baselineRef: baseline.ref }),
  ).rejects.toThrow("integration runner is still pending")
  const before = await revParse(path, "HEAD")
  const proof = await runExecutionChecks(root, baseline.plan, () => undefined, {
    baselineRef: baseline.ref,
    integrationBaselineRef: baseline.approvalRef,
  })
  expect(proof).toHaveLength(2)
  expect(proof.join("\n")).toContain("approved integration baseline verified")
  expect(await revParse(path, "HEAD")).toBe(before)
  expect(await Bun.file(join(path, "scripts/check-integration.ts")).exists()).toBe(true)
  const acceptance = await runGates(required(plan.checks, "plan checks"), path, () => undefined)
  expect(acceptance[0]?.passed).toBe(false)
  await baseline.unchanged()
})

test("saved completion cannot hide a task without matching integration records and reachable landing evidence", async () => {
  const { root, path, plan } = await acceptedBaseline()
  const checkpoint = required(await loadCheckpoint(root, SLUG), "await loadCheckpoint root SLUG")
  required(checkpoint.tasks.bootstrap, "checkpoint tasks bootstrap").landingOid = "missing-landing"
  await saveCheckpoint(root, checkpoint)
  await expect(
    verifiedExecutionBaseline(root, plan, parseFactoryConfig('base_branch="main"'), noop),
  ).rejects.toThrow()
  required(checkpoint.tasks.bootstrap, "checkpoint tasks bootstrap").landingOid = await revParse(
    path,
    "HEAD",
  )
  await saveCheckpoint(root, checkpoint)
  await expect(
    verifiedExecutionBaseline(root, plan, parseFactoryConfig('base_branch="main"'), noop),
  ).rejects.toThrow("disagrees with integration records")
})

test("readiness evidence is invalidated when saved state changes after pinning the integration baseline", async () => {
  const { root, plan } = await acceptedBaseline()
  const baseline = await verifiedExecutionBaseline(
    root,
    plan,
    parseFactoryConfig('base_branch="main"'),
    noop,
  )
  const checkpoint = required(await loadCheckpoint(root, SLUG), "await loadCheckpoint root SLUG")
  required(checkpoint.tasks.bootstrap, "checkpoint tasks bootstrap").developerFailureCount = 1
  await saveCheckpoint(root, checkpoint)
  await expect(baseline.unchanged()).rejects.toThrow("baseline changed")
})

test("constraint coverage and real committed sources cannot be omitted", async () => {
  const { root, plan } = await acceptedBaseline()
  const baseline = await verifiedExecutionBaseline(
    root,
    plan,
    parseFactoryConfig('base_branch="main"'),
    noop,
  )
  expect(
    executionIssue({
      ...baseline.plan,
      executionChecks: required(baseline.plan.executionChecks, "baseline plan executionChecks").map(
        (check) => {
          if (check.tasks.includes("consumer")) {
            return { ...check, constraints: [] }
          }
          return check
        },
      ),
    }),
  ).toContain("source-specific constraints")
  const changed = required(baseline.plan.executionChecks, "baseline plan executionChecks").map(
    (check) => ({
      ...check,
      constraints: check.constraints?.map((constraint) => ({
        ...constraint,
        sources: ["absent-source.ts"],
      })),
    }),
  )
  await expect(
    runExecutionChecks(root, { ...baseline.plan, executionChecks: changed }, () => undefined, {
      baselineRef: baseline.ref,
    }),
  ).rejects.toThrow()
})

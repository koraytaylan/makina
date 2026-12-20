import { expect, test } from "bun:test"
import { mkdir, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { checkoutState } from "../src/checkoutSnapshot.ts"
import type { TaskCheckpoint } from "../src/checkpointTypes.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { INVOKING_SESSION_ID_KEY, SESSION_ID_FIELD } from "../src/externalKeys.ts"
import type { FactoryDeps } from "../src/factoryTypes.ts"
import { commitAll } from "../src/gitTree.ts"
import { withJournal } from "../src/journal.ts"
import { loadPlan } from "../src/plan.ts"
import { amendPlanForTask } from "../src/planAmendment.ts"
import {
  MAX_TOOLCHAIN_AMENDMENTS,
  PlanAmendmentBoundaryError,
  refundInterruptedEscalation,
  refundToolchainAmendment,
} from "../src/planAmendmentEscalation.ts"
import { createSerializer } from "../src/sequential.ts"
import { SessionStallError } from "../src/sessionStallError.ts"
import type { SessionApi } from "../src/sessions.ts"
import type { Plan } from "../src/types.ts"
import { UnrestoredCheckoutError } from "../src/unrestoredCheckoutError.ts"
import { baseCheckpoint } from "./checkpointFixtures.ts"
import { withStateHome } from "./env.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { testJournal } from "./journalFixture.ts"
import { packetBody, packetFrontmatter, writePlanDirectory } from "./planFixture.ts"

const PLAN = "docs/plans/01-x"
const scratch = scratchDirectories("makina-plan-refund-")

function refundCheckpoint(root: string) {
  return baseCheckpoint(root, {
    slug: "01-x",
    planDir: PLAN,
    planBranch: "plan/01-x",
    integrationWorktree: root,
  })
}

async function withRefundState(prefix: string, run: () => Promise<void>): Promise<void> {
  const journal = await testJournal()
  await withStateHome(prefix, () => withJournal(journal, run))
}

test("a toolchain-only amendment past its refund budget leaves the task's one escalation spent", async () => {
  const root = await realpath(await scratch())
  const contract: Plan = {
    dir: `${root}/${PLAN}`,
    relPath: PLAN,
    slug: "01-x",
    dependsOn: [],
    status: "todo",
    scope: "",
    architecture: "",
    tasks: [],
    checks: [{ name: "suite", command: "true" }],
  }
  const previous = { ...contract, toolchains: ["git"] }
  const amended = { ...contract, toolchains: ["git", "bun"] }
  const refund = (
    refunded: number,
    logs: string[],
  ): Promise<{ attempts: number | undefined; refunded: number | undefined }> => {
    const tstate = { amendmentAttempts: 1, toolchainAmendments: refunded } as TaskCheckpoint
    const checkpoint = refundCheckpoint(root)
    checkpoint.tasks["0101"] = tstate
    const deps = { root, plan: previous, log: (line: string) => logs.push(line) }
    return refundToolchainAmendment(
      deps as unknown as Parameters<typeof refundToolchainAmendment>[0],
      checkpoint,
      {
        taskId: "0101",
        tstate,
        amended,
      },
    ).then(() => ({ attempts: tstate.amendmentAttempts, refunded: tstate.toolchainAmendments }))
  }
  await withRefundState("makina-refund-", async () => {
    const granted: string[] = []
    expect(await refund(MAX_TOOLCHAIN_AMENDMENTS - 1, granted)).toEqual({
      attempts: 0,
      refunded: MAX_TOOLCHAIN_AMENDMENTS,
    })
    expect(granted).toEqual([
      "task 0101: the amendment only added toolchains, so the task keeps its contract amendment",
    ])
    // The budget of three refunds is spent: the next toolchain-only amendment keeps its escalation.
    const exhausted: string[] = []
    expect(await refund(MAX_TOOLCHAIN_AMENDMENTS, exhausted)).toEqual({
      attempts: 1,
      refunded: MAX_TOOLCHAIN_AMENDMENTS,
    })
    expect(exhausted).toEqual([])
  })
})

test("PlanAmendmentBoundaryError is an UnrestoredCheckoutError", () => {
  const err = new PlanAmendmentBoundaryError("boundary broken")
  expect(err).toBeInstanceOf(UnrestoredCheckoutError)
  expect(err).toBeInstanceOf(PlanAmendmentBoundaryError)
})

const PLAN_MD =
  "---\ntoolchains: [git]\nobjective: validate the plan\nchecks: [{name: diff, command: 'git diff --check'}]\n---\n# doc\n"

async function writeMinimalPlan(root: string): Promise<void> {
  await writeFile(join(root, ".gitignore"), ".makina/\n")
  await writePlanDirectory(
    join(root, PLAN),
    [
      {
        name: "0101-a.md",
        frontmatter: packetFrontmatter(),
        body: packetBody("`git diff --check` passes. [INV-1]"),
      },
    ],
    { plan: PLAN_MD },
  )
}

test("refundInterruptedEscalation refunds amendment attempts on SessionStallError", async () => {
  const root = await realpath(await scratch())
  await initTestRepository(root)
  await writeMinimalPlan(root)
  await commitAll(root, "test: seed plan")
  const before = await checkoutState(root)
  let refunded = false
  await withRefundState("makina-stall-refund-", async () => {
    const checkpoint = refundCheckpoint(root)
    checkpoint.planCorrection = { kept: before.head, amendment: true }
    const deps = {
      root,
      [INVOKING_SESSION_ID_KEY]: "parent-1",
      log: () => undefined,
      config: parseFactoryConfig(""),
    } as unknown as FactoryDeps
    await refundInterruptedEscalation(
      { deps, checkpoint, integrationWorktree: root, before },
      new SessionStallError("stalled"),
      () => {
        refunded = true
      },
    )
    expect(refunded).toBe(true)
    expect(checkpoint.planCorrection).toBeUndefined()
  })
})

function noopAmendmentApi(root: string): SessionApi {
  let created = 0
  let scratchDir = ""
  let committedRoot = false
  const messages = new Map<string, unknown[]>()
  return {
    modelGrammar: { accepts: () => true },
    create: (input: { directory?: string }) => {
      created += 1
      scratchDir = input.directory ?? ""
      return Promise.resolve({ id: `amend-${created}` })
    },
    move: () => Promise.resolve(),
    wait: () => Promise.resolve(),
    get: () => Promise.resolve({ directory: scratchDir }),
    interrupt: () => Promise.resolve(),
    remove: () => Promise.resolve(),
    environment: () => Promise.resolve(),
    clearEnvironment: () => Promise.resolve(),
    synthetic: () => Promise.resolve(),
    prompt: async (input: { [SESSION_ID_FIELD]: string; id?: string; text?: string }) => {
      const id = input[SESSION_ID_FIELD]
      const authNote = "# Authorization\n\n- Amended in parallel\n"
      const planNote = `${PLAN_MD}\nClarified scope.\n`
      await mkdir(join(scratchDir, PLAN), { recursive: true })
      await writeFile(join(scratchDir, PLAN, "AUTHORIZATION.md"), authNote)
      await writeFile(join(scratchDir, PLAN, "PLAN.md"), planNote)
      if (!committedRoot) {
        committedRoot = true
        await writeFile(
          join(root, PLAN, "tasks", "0102-b.md"),
          `---\n${packetFrontmatter({ id: '"b"' })}\n---\n${packetBody("`git diff --check` passes. [INV-1]")}`,
        )
        await commitAll(root, "docs(plan): concurrent task change on plan branch")
      }
      const list = messages.get(id) ?? []
      const n = list.length + 1
      list.push(
        { type: "user", id: input.id ?? `u${n}`, text: input.text ?? "" },
        { type: "assistant", id: `a${n}`, finish: "stop", text: "Recorded amendment." },
      )
      messages.set(id, list)
      return { id: input.id }
    },
    context: (input: { [SESSION_ID_FIELD]: string }) =>
      Promise.resolve(messages.get(input[SESSION_ID_FIELD]) ?? []),
  } as unknown as SessionApi
}

test("amendPlanForTask clears planCorrection when drafted cherry-pick is a no-op so landingChain stays unblocked", async () => {
  const root = await realpath(await scratch())
  await initTestRepository(root)
  await writeMinimalPlan(root)
  await commitAll(root, "test: seed plan")
  const config = {
    ...parseFactoryConfig(""),
    agentRetries: 0,
    agentRetryBackoffMs: 0,
    models: {
      architect: "test/arch#high",
      developer: "test/dev#medium",
      reviewer: "test/rev#medium",
    },
  }
  const plan = await loadPlan(join(root, PLAN))
  plan.relPath = PLAN
  await withRefundState("makina-noop-amend-", async () => {
    const checkpoint = refundCheckpoint(root)
    const tstate = { amendmentAttempts: 0 } as TaskCheckpoint
    checkpoint.tasks.a = tstate
    const deps = {
      root,
      plan,
      api: noopAmendmentApi(root),
      config,
      [INVOKING_SESSION_ID_KEY]: "parent-1",
      toolCalling: "code-mode",
      log: () => undefined,
      tracking: { lifetimes: new Map(), parents: new Map() },
    } as unknown as FactoryDeps

    const result = await amendPlanForTask({
      deps,
      checkpoint,
      taskId: "a",
      taskWorktree: root,
      tstate,
      evidence: "blocker",
      serialized: createSerializer(),
    })
    expect("blocked" in result).toBe(true)
    expect(checkpoint.planCorrection).toBeUndefined()
  })
})

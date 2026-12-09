/** Host-verified repair acceptance: invalid reviews, host proofs and the host-required targets. */
import { afterEach, expect, spyOn, test } from "bun:test"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { attemptRecordDirectory } from "@makina/core/attemptRecord.ts"
import {
  loadCheckpoint,
  planBranchName,
  saveCheckpoint,
  slugDir,
  stopRequestPath,
  taskBranchName,
  taskWorktreePath,
} from "@makina/core/checkpoint.ts"
import { stopRequested } from "@makina/core/checkpointStop.ts"
import { failureFingerprint } from "@makina/core/gateFingerprint.ts"
import { gitOk } from "@makina/core/git.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { PLAN_GATE_CORRECTION_SUBJECT } from "@makina/core/planCorrectionRecord.ts"
import { returnCommands } from "@makina/core/taskCheckoutLeft.ts"
import { completeReport } from "@makina/core/test/developerReport.ts"
import { LIFECYCLE_TEST_TIMEOUT_MS } from "@makina/core/test/lifecycleFixtures.ts"
import { required } from "@makina/core/test/required.ts"
import {
  closeRepairFixtures,
  FAST_RETRIES,
  fixture,
  lastNotice,
  REJECT,
} from "./repairCommandFixture.ts"
import { ACCEPT_REPAIR } from "./repairSessionHarness.ts"

const repairBlockers = await import("@makina/core/repairBlockers.ts")

afterEach(closeRepairFixtures)

test.each([
  "contradictory",
  "malformed",
  "missing proofs",
  "failed proofs",
  "mismatched negative proof",
  "reviewer edits",
  "checkpoint edits",
])("%s review cannot accept a repair, including after architect takeover", async (kind) => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  let reviewerWrites = 0
  if (kind === "checkpoint edits") {
    await mkdir(join(h.root, "docs/plans/0004-target"), { recursive: true })
    await writeFile(join(h.root, "docs/plans/0004-target/STATUS.md"), "target plan\n")
  }
  h.setWorker(async (role) => {
    if (role !== "reviewer") {
      return completeReport("Claimed repair complete")
    }
    if (kind === "contradictory") {
      return REJECT.replace('"REJECT"', '"ACCEPT"')
    }
    if (kind === "malformed") {
      return "All good"
    }
    if (kind === "missing proofs") {
      return '{"verdict":"ACCEPT","findings":[]}'
    }
    if (kind === "failed proofs") {
      return ACCEPT_REPAIR.replace('"exitCode":0', '"exitCode":1')
    }
    if (kind === "mismatched negative proof") {
      return ACCEPT_REPAIR.replace('"exitCode":0', '"exitCode":1,"expectedExitCode":2')
    }
    if (kind === "checkpoint edits") {
      await mkdir(join(h.root, ".makina/factory/0004-target"), { recursive: true })
      reviewerWrites += 1
      await writeFile(
        join(h.root, ".makina/factory/0004-target/state.json"),
        JSON.stringify({ unauthorized: reviewerWrites }),
      )
      return ACCEPT_REPAIR
    }
    reviewerWrites += 1
    await mkdir(join(h.root, "docs/plans"), { recursive: true })
    await writeFile(
      join(h.root, "docs/plans/reviewer-drift.md"),
      `unauthorized reviewer write ${reviewerWrites}\n`,
    )
    return ACCEPT_REPAIR
  })
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  const specificBlockers: Record<string, string> = {
    contradictory: "The repair needs your answers before it can continue",
  }
  expect(result.error).toContain(specificBlockers[kind] ?? "repair remains blocked, not accepted")
  expect(h.create.mock.calls.some(([input]) => String(input?.title).startsWith("Architect:"))).toBe(
    true,
  )
})

test.each([REJECT, '{"verdict":"ACCEPT","findings":[]}'])(
  "review cannot split authoritative decisions and proofs between payloads: %s",
  async (second) => {
    const h = await fixture()
    await h.configure(FAST_RETRIES)
    h.setWorker((role) => {
      let choice6: string
      if (role === "reviewer") {
        choice6 = `\`\`\`json\n${ACCEPT_REPAIR}\n\`\`\`\n\`\`\`json\n${second}\n\`\`\``
      } else {
        choice6 = completeReport("Claimed repair complete")
      }
      return Promise.resolve(choice6)
    })
    await h.invoke()
    const result = JSON.parse((await h.feedback()).content)
    expect(result.ok).toBe(false)
    expect(result.error).toContain("Invalid independent review report")
  },
)

test("a host baseline recovery failure after a repair rejects it before any reviewer, leaving the saved run unchanged", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  const rewritten = (
    await gitOk(h.root, ["commit-tree", "HEAD^{tree}", "-m", "test: rewritten base"])
  ).trim()
  await saveCheckpoint(h.root, {
    slug: "0004-target",
    planDir: "docs/plans/0004-target",
    baseBranch: "main",
    base: rewritten,
    phase: "stopped",
    planBranch: planBranchName("0004-target"),
    integrationWorktree: join(h.root, ".makina/factory/0004-target/wt/plan"),
    startedAt: Date.now(),
    updatedAt: Date.now(),
    tasks: {},
  })
  const state = await readFile(join(slugDir(h.root, "0004-target"), "state.json"), "utf8")
  await h.invoke("repair repeated checks")
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("Host baseline recovery after the repair failed")
  expect(result.error).toContain(`saved base ${rewritten} is no longer an ancestor`)
  expect(
    h.create.mock.calls.some(([input]) => String(input?.title).startsWith("Architect review")),
  ).toBe(false)
  expect(await readFile(join(slugDir(h.root, "0004-target"), "state.json"), "utf8")).toBe(state)
})

test("the host re-pins a repaired run's saved base itself, and ACCEPT still cannot hide an unresolved readiness failure", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  const base = (await gitOk(h.root, ["rev-parse", "HEAD"])).trim()
  await saveCheckpoint(h.root, {
    slug: "0004-target",
    planDir: "docs/plans/0004-target",
    baseBranch: "main",
    base,
    phase: "stopped",
    planBranch: planBranchName("0004-target"),
    integrationWorktree: join(h.root, ".makina/factory/0004-target/wt/plan"),
    startedAt: Date.now(),
    updatedAt: Date.now(),
    tasks: {},
  })
  await writeFile(join(h.root, "cadence.md"), "Document repair only\n")
  await gitOk(h.root, ["add", "--", "cadence.md"])
  await gitOk(h.root, ["commit", "-qm", "fix(plan): update cadence"])
  await h.invoke("repair repeated checks")
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  // The base the repair's own commit advanced is recovered by the host, not left to a role.
  expect(result.error).not.toContain("Implementation cannot resume safely")
  expect((await loadCheckpoint(h.root, "0004-target"))?.base).toBe(
    (await gitOk(h.root, ["rev-parse", "HEAD"])).trim(),
  )
  // The reviewer finished; the host's own readiness proof is what failed.
  expect(result.error).toContain("Host continuation proof failed after independent ACCEPT")
  expect(result.error).toContain("preflight_checks")
  expect(result.error).not.toContain("Role execution failed")
  expect(
    h.create.mock.calls.some(([input]) => String(input?.title).startsWith("Architect review")),
  ).toBe(true)
})

test("repair rejects a review target outside the published plan namespace", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  h.setWorker((role) => {
    let choice7: string
    if (role === "reviewer") {
      choice7 = ACCEPT_REPAIR.replace("0004-target", "../outside")
    } else {
      choice7 = completeReport("Claimed repair complete")
    }
    return Promise.resolve(choice7)
  })
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("no valid targeted-plan proof record")
})

test("repair rejects a nonexistent published target even when independent review claims acceptance", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  h.setWorker((role) => {
    let choice8: string
    if (role === "reviewer") {
      choice8 = ACCEPT_REPAIR.replace("0004-target", "0005-missing")
    } else {
      choice8 = completeReport("Claimed repair complete")
    }
    return Promise.resolve(choice8)
  })
  await h.invoke()
  expect(JSON.parse((await h.feedback()).content).ok).toBe(false)
})

test.each(["developer", "reviewer"])(
  "repair cannot accept an unavailable implementation %s model",
  async (role) => {
    const h = await fixture()
    await h.configure(`${FAST_RETRIES}\n[models]\n${role}="test/unavailable"\n`)
    await h.invoke()
    const result = JSON.parse((await h.feedback()).content)
    expect(result.ok).toBe(false)
    expect(result.error).toContain(`factory.toml models.${role}`)
    expect(result.error).toContain("not an available model")
  },
)

async function seedHealthyPlan(root: string): Promise<void> {
  await Bun.$`cp -R ${join(root, "docs/plans/0004-target")} ${join(root, "docs/plans/0003-healthy")}`.quiet()
  await gitOk(root, ["add", "--", "docs/plans/0003-healthy"])
  await gitOk(root, ["commit", "-qm", "test: seed a healthy sibling plan"])
}

test.each(["interrupted run", "named plan"])(
  "an ACCEPT naming only a healthy plan cannot skip the %s the repair was admitted for",
  async (kind) => {
    const h = await fixture()
    await h.configure(FAST_RETRIES)
    await seedHealthyPlan(h.root)
    if (kind === "interrupted run") {
      await saveCheckpoint(h.root, {
        slug: "0004-target",
        planDir: "docs/plans/0004-target",
        baseBranch: "main",
        base: (await gitOk(h.root, ["rev-parse", "HEAD"])).trim(),
        phase: "failed",
        planBranch: planBranchName("0004-target"),
        integrationWorktree: join(h.root, ".makina/factory/0004-target/wt/plan"),
        startedAt: Date.now(),
        updatedAt: Date.now(),
        tasks: {},
      })
    }
    h.setWorker((role) => {
      let choice10: string
      if (role === "reviewer") {
        choice10 = ACCEPT_REPAIR.replace("0004-target", "0003-healthy")
      } else {
        choice10 = completeReport("Claimed repair complete")
      }
      return Promise.resolve(choice10)
    })
    let choice9: "" | "repair docs/plans/0004-target/PLAN.md."
    if (kind === "named plan") {
      choice9 = "repair docs/plans/0004-target/PLAN.md."
    } else {
      choice9 = ""
    }
    await h.invoke(choice9)
    const result = JSON.parse((await h.feedback()).content)
    const reviewer = h.prompt.mock.calls.find(([input]) => input.sessionID === "repair-role-2")
    expect(reviewer?.[0].text).toContain("0004-target: the independent review")
    expect(result.ok).toBe(false)
    expect(result.error).toContain("omitted host-required targets 0004-target")
  },
)

test("a healthy sibling plan is accepted when the review covers every required target once", async () => {
  const h = await fixture()
  await seedHealthyPlan(h.root)
  const review = JSON.parse(ACCEPT_REPAIR)
  review.targets = ["0004-target", "0003-healthy", "0004-target"]
  h.setWorker((role) => {
    let choice11: string
    if (role === "reviewer") {
      choice11 = JSON.stringify(review)
    } else {
      choice11 = completeReport("Verified repair committed")
    }
    return Promise.resolve(choice11)
  })
  await h.invoke("repair 0004-target")
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(true)
  const evidence = String(result.feedback).split("\n")
  const verified = (slug: string) => evidence.filter((line) => line.includes(slug)).length
  expect(verified("0004-target")).toBeGreaterThan(0)
  expect(verified("0004-target")).toBe(verified("0003-healthy"))
})

/**
 * Repair the target plan's failed run, which carries a stop marker from `source`, with a reviewer
 * that answers `verdict`: whether the repair was accepted, its error, and whether the marker is held.
 */
async function repairMarkedRun(source: string, verdict: string) {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  await deferredDependentRun(h.root, "failed")
  const marker = stopRequestPath(h.root, "0004-target")
  await writeFile(marker, `${JSON.stringify({ source, requestedAt: Date.now() })}\n`)
  h.setWorker((role) => {
    if (role === "reviewer") {
      return Promise.resolve(verdict)
    }
    return Promise.resolve(completeReport("Verified repair committed"))
  })
  await h.invoke("repair 0004-target")
  const result = JSON.parse((await h.feedback()).content)
  return { accepted: result.ok, error: result.error, held: await Bun.file(marker).exists() }
}

test.each([
  ["accepted", ACCEPT_REPAIR, { accepted: true, held: false }],
  ["rejected", REJECT, { accepted: false, held: true }],
])(
  "a %s repair settles the automatic repair's exhausted stop marker",
  async (_name, verdict, settled) => {
    expect(await repairMarkedRun("automatic-repair", verdict)).toMatchObject(settled)
  },
)

test.each([
  ["an accepted", ACCEPT_REPAIR, true],
  ["a rejected", REJECT, false],
])("%s repair keeps a stop a person requested", async (_name, verdict, accepted) => {
  expect(await repairMarkedRun("chat", verdict)).toMatchObject({ accepted, held: true })
})

test.each([
  [
    "would still stop on a blocker",
    () => Promise.resolve(["0004-target proof: its plan-amendment budget is spent"]),
    "The repaired run would stop on a blocker that repair did not clear: 0004-target proof: its plan-amendment budget is spent",
  ],
  [
    "cannot be checked for blockers",
    () => Promise.reject(new Error("ENOSPC: no space left on device")),
    "Host could not check the blockers the repaired run would stop on: ENOSPC: no space left on device",
  ],
])(
  "a repair the reviewer accepts whose run %s is the host's refusal and lifts no stop marker",
  async (_name, blockers, refusal) => {
    const checked = spyOn(repairBlockers, "repairResumeBlockers").mockImplementation(blockers)
    try {
      const { accepted, error, held } = await repairMarkedRun("automatic-repair", ACCEPT_REPAIR)
      expect([accepted, held]).toEqual([false, true])
      expect(error).toContain(refusal)
      expect(error).not.toContain("Role execution failed")
    } finally {
      checked.mockRestore()
    }
  },
)

/** The branch the target plan's one task saves its work on. */
const PROOF_BRANCH = taskBranchName("0004-target", "proof")

/** A configured task gate that fails wherever it runs: the gate the saved failure names, still red. */
const FAILING_UNIT_GATE = '[[gates]]\nname = "unit"\nscope = "task"\ncommand = "false"\n'

/**
 * A stopped run of the ready plan whose one task, `proof`, failed and has already been retried twice
 * for that failure. Its plan and task branches are saved at the base, so its real gates replay there.
 */
async function retriedFailedRun(repository: string): Promise<void> {
  const base = await declareReadyPlan(repository, ["proof"], "test: make the plan ready to resume")
  const planBranch = planBranchName("0004-target")
  await gitOk(repository, ["branch", planBranch, base])
  await gitOk(repository, ["branch", PROOF_BRANCH, base])
  const reason = "gate unit failed: assertion A"
  const fingerprint = failureFingerprint(reason)
  await saveCheckpoint(repository, {
    slug: "0004-target",
    planDir: "docs/plans/0004-target",
    baseBranch: "main",
    base,
    phase: "stopped",
    planBranch,
    integrationWorktree: join(repository, ".makina/factory/0004-target/wt/plan"),
    startedAt: Date.now(),
    updatedAt: Date.now(),
    tasks: {
      proof: {
        stage: "failed",
        worktree: taskWorktreePath(repository, "0004-target", "proof"),
        branch: PROOF_BRANCH,
        transientRetries: 0,
        gateAttempts: 0,
        reviewAttempts: 0,
        mergeAttempts: 0,
        failureReason: reason,
        retryFailures: [fingerprint, fingerprint],
      },
    },
  })
}

test(
  "a repair the reviewer accepts is not accepted while a failed task's original blocker still fails on its saved branch",
  async () => {
    const h = await fixture()
    await h.configure(`${FAST_RETRIES}${FAILING_UNIT_GATE}`)
    await retriedFailedRun(h.root)
    await h.invoke("repair 0004-target")
    const result = JSON.parse((await h.feedback()).content)
    expect(result.ok).toBe(false)
    expect(result.error).toContain(
      `Host continuation proof failed after independent ACCEPT: Original plan blocker 'proof' (branch ${PROOF_BRANCH})`,
    )
    expect(result.error).toContain("gate 'unit' (false) -> exit 1")
    // A blocker that did not replay clean keeps the retries its task has used.
    const saved = await loadCheckpoint(h.root, "0004-target")
    expect(saved?.tasks.proof.retryFailures).toHaveLength(2)
  },
  LIFECYCLE_TEST_TIMEOUT_MS,
)

test(
  "a repair whose failed task's original blocker replays clean is accepted, and that task's retry history restarts",
  async () => {
    const h = await fixture()
    await h.configure(FAST_RETRIES)
    await retriedFailedRun(h.root)
    await h.invoke("repair 0004-target")
    const result = JSON.parse((await h.feedback()).content)
    expect(result.ok).toBe(true)
    const saved = await loadCheckpoint(h.root, "0004-target")
    expect(saved?.tasks.proof.retryFailures).toEqual([])
  },
  LIFECYCLE_TEST_TIMEOUT_MS,
)

/** The Feasibility row of one task, whose compatibility witness is the plan's baseline preflight check. */
const feasibilityRow = (task: string): string =>
  `| ${task} | none | git diff --check | baseline |\n`

/**
 * Make the target plan ready to resume and commit it: the baseline preflight check a ready plan
 * declares and a Feasibility row for each of `tasks`.
 * @returns The commit.
 */
async function declareReadyPlan(
  repository: string,
  tasks: readonly string[],
  message: string,
): Promise<string> {
  const root = join(repository, "docs/plans/0004-target")
  const planFile = join(root, "PLAN.md")
  await writeFile(
    planFile,
    (await readFile(planFile, "utf8")).replace(
      "toolchains: [bun, git]\n",
      'toolchains: [bun, git]\npreflight_checks: [{name: baseline, command: "git diff --check"}]\n',
    ),
  )
  const architecture = join(root, "ARCHITECTURE.md")
  await writeFile(
    architecture,
    `${await readFile(architecture, "utf8")}\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n| --- | --- | --- | --- |\n${tasks.map(feasibilityRow).join("")}`,
  )
  await gitOk(repository, ["add", "--", "docs/plans/0004-target"])
  await gitOk(repository, ["commit", "-qm", message])
  return (await gitOk(repository, ["rev-parse", "HEAD"])).trim()
}

/**
 * A stopped run with two unfinished tasks: `proof` still to develop, and `dependent`, which waits on
 * `proof` and whose failure has already been retried twice. Its failure is deferred, not replayed,
 * and its retry waits for `proof` to land.
 */
async function declareDependentPlan(repository: string): Promise<string> {
  const root = join(repository, "docs/plans/0004-target")
  const planFile = join(root, "PLAN.md")
  const execution = await readFile(planFile, "utf8")
  await writeFile(
    planFile,
    execution.replace("tasks: [proof], role", "tasks: [proof, dependent], role"),
  )
  await writeFile(
    join(root, "tasks/0102-dependent.md"),
    "---\nid: dependent\ntitle: Dependent\nworkstream: '0100'\nkind: task\ndepends_on: [proof]\ngated: false\ntouches: [src/dependent.ts]\nstatus: todo\nmerged_as: ''\nchecks: [{name: focused, command: 'git diff --check'}]\n---\n# Dependent\n\n**Steps:**\n1. Implement the dependent.\n\n- **Done when:** `git diff --check` succeeds.\n",
  )
  return declareReadyPlan(
    repository,
    ["proof", "dependent"],
    "test: declare a deferred dependent task",
  )
}

/** A saved run of the declared plan, stopped unless `phase` says failed, in which `dependent` has used its retries of one failure. */
async function deferredDependentRun(
  repository: string,
  phase: "stopped" | "failed" = "stopped",
): Promise<void> {
  const base = await declareDependentPlan(repository)
  const reason = "gate unit failed: assertion A"
  const fingerprint = failureFingerprint(reason)
  const common = {
    transientRetries: 0,
    gateAttempts: 0,
    reviewAttempts: 0,
    mergeAttempts: 0,
  }
  await saveCheckpoint(repository, {
    slug: "0004-target",
    planDir: "docs/plans/0004-target",
    baseBranch: "main",
    base,
    phase,
    planBranch: planBranchName("0004-target"),
    integrationWorktree: join(repository, ".makina/factory/0004-target/wt/plan"),
    startedAt: Date.now(),
    updatedAt: Date.now(),
    tasks: {
      proof: {
        ...common,
        stage: "develop",
        worktree: taskWorktreePath(repository, "0004-target", "proof"),
        branch: "makina/0004-target/proof",
      },
      dependent: {
        ...common,
        stage: "failed",
        worktree: taskWorktreePath(repository, "0004-target", "dependent"),
        branch: "makina/0004-target/dependent",
        failureReason: reason,
        retryFailures: [fingerprint, fingerprint],
      },
    },
  })
}

test("a repair is accepted while a failed task waits for unlanded work, its retry history kept", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  await deferredDependentRun(h.root)
  await h.invoke("repair 0004-target")
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(true)
  const saved = await loadCheckpoint(h.root, "0004-target")
  expect(saved?.tasks.dependent.retryFailures).toHaveLength(2)
})

/** The saved run of {@link retriedFailedRun}, edited by `edit` and saved again. */
async function editSavedRun(
  repository: string,
  edit: (checkpoint: NonNullable<Awaited<ReturnType<typeof loadCheckpoint>>>) => void,
): Promise<void> {
  const checkpoint = required(await loadCheckpoint(repository, "0004-target"), "the saved run")
  edit(checkpoint)
  await saveCheckpoint(repository, checkpoint)
}

test("a repair of a plan whose task checkout the host left as found and holds a stray file is refused before any architect turn, with the checkout and its commands", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  await retriedFailedRun(h.root)
  const path = taskWorktreePath(h.root, "0004-target", "proof")
  const head = (await gitOk(h.root, ["rev-parse", PROOF_BRANCH])).trim()
  await gitOk(h.root, ["worktree", "add", "-q", path, PROOF_BRANCH])
  await writeFile(join(path, "stray.txt"), "an edit a read-only role must not make\n")
  const reason = "its reviewer changed it and the host could not restore the reviewed snapshot"
  await editSavedRun(h.root, (saved) => {
    saved.tasks.proof.checkoutLeft = { head, reason }
  })
  await h.invoke("repair 0004-target")
  expect(lastNotice(h)).toContain(
    `refused: the host left the checkout ${path} of ${PROOF_BRANCH} as it found it and commits nothing in it: ${reason}`,
  )
  expect(lastNotice(h)).toContain(`(in that checkout: ${returnCommands(PROOF_BRANCH, head)})`)
  expect(h.create).not.toHaveBeenCalled()
  expect(await stopRequested(h.root, "0004-target")).toBe(false)
  expect((await loadCheckpoint(h.root, "0004-target"))?.tasks.proof.checkoutLeft).toEqual({
    head,
    reason,
  })
  const directory = attemptRecordDirectory(h.root, "repairs")
  const records = await readdir(directory)
  expect(records).toHaveLength(1)
  expect(JSON.parse(await readFile(join(directory, records[0] ?? ""), "utf8"))).toMatchObject({
    phase: "refused",
  })
})

test("a repair of a plan whose task checkout names a session not confirmed stopped is refused with that mark's text, even when the checkout is clean", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  await retriedFailedRun(h.root)
  const head = (await gitOk(h.root, ["rev-parse", PROOF_BRANCH])).trim()
  const left = {
    head,
    reason: "its reviewer session ses_unconfirmed could not be confirmed stopped",
    session: "ses_unconfirmed",
  }
  await editSavedRun(h.root, (saved) => {
    saved.tasks.proof.checkoutLeft = left
  })
  await h.invoke("repair 0004-target")
  expect(lastNotice(h)).toContain(
    `commits nothing in it: ${left.reason}. That session may still write there`,
  )
  expect(h.create).not.toHaveBeenCalled()
  expect((await loadCheckpoint(h.root, "0004-target"))?.tasks.proof.checkoutLeft).toEqual(left)
})

test(
  "a repair of a plan whose plan checkout holds a correction no review accepted returns it first, then repairs",
  async () => {
    const h = await fixture()
    await h.configure(FAST_RETRIES)
    await retriedFailedRun(h.root)
    const planBranch = planBranchName("0004-target")
    const path = join(h.root, ".makina/factory/0004-target/wt/plan")
    const kept = (await gitOk(h.root, ["rev-parse", planBranch])).trim()
    await gitOk(h.root, ["worktree", "add", "-q", path, planBranch])
    await writeFile(join(path, "corrected.txt"), "a plan gate correction\n")
    await commitAll(path, PLAN_GATE_CORRECTION_SUBJECT)
    await editSavedRun(h.root, (saved) => {
      saved.planCorrection = { kept }
    })
    await h.invoke("repair 0004-target")
    expect((await gitOk(h.root, ["rev-parse", planBranch])).trim()).toBe(kept)
    expect((await loadCheckpoint(h.root, "0004-target"))?.planCorrection).toBeUndefined()
    expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
    expect(h.create).toHaveBeenCalled()
  },
  LIFECYCLE_TEST_TIMEOUT_MS,
)

/** Host-verified repair acceptance: invalid reviews, host proofs and the host-required targets. */
import { afterEach, expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  loadCheckpoint,
  planBranchName,
  saveCheckpoint,
  slugDir,
  stopRequestPath,
  taskWorktreePath,
} from "@makina/core/checkpoint.ts"
import { failureFingerprint } from "@makina/core/gateFingerprint.ts"
import { gitOk } from "@makina/core/git.ts"
import { completeReport } from "@makina/core/test/developerReport.ts"
import { closeRepairFixtures, FAST_RETRIES, fixture, REJECT } from "./repairCommandFixture.ts"
import { ACCEPT_REPAIR } from "./repairSessionHarness.ts"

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

test.each([
  ["accepted", true, false],
  ["rejected", false, true],
])(
  "a %s repair settles the automatic repair's exhausted stop marker",
  async (_name, accepted, held) => {
    const h = await fixture()
    await h.configure(FAST_RETRIES)
    const marker = stopRequestPath(h.root, "0004-target")
    await mkdir(slugDir(h.root, "0004-target"), { recursive: true })
    await writeFile(
      marker,
      `${JSON.stringify({ source: "automatic-repair", requestedAt: Date.now() })}\n`,
    )
    h.setWorker((role) => {
      if (role !== "reviewer") {
        return Promise.resolve(completeReport("Verified repair committed"))
      }
      if (accepted) {
        return Promise.resolve(ACCEPT_REPAIR)
      }
      return Promise.resolve(REJECT)
    })
    await h.configure(FAST_RETRIES)
    await h.invoke("repair 0004-target")
    const result = JSON.parse((await h.feedback()).content)
    expect(result.ok).toBe(accepted)
    expect(await Bun.file(marker).exists()).toBe(held)
  },
)

test("a repair the reviewer accepts is not accepted while a failed task would be refused again on resume", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  const base = (await gitOk(h.root, ["rev-parse", "HEAD"])).trim()
  const reason = "gate unit failed: assertion A"
  const fingerprint = failureFingerprint(reason)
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
    tasks: {
      proof: {
        stage: "failed",
        worktree: join(h.root, ".makina/factory/0004-target/wt/proof"),
        branch: "makina/0004-target/proof",
        transientRetries: 0,
        gateAttempts: 0,
        reviewAttempts: 0,
        mergeAttempts: 0,
        failureReason: reason,
        retryFailures: [fingerprint, fingerprint],
      },
    },
  })
  await h.invoke("repair 0004-target")
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("not accepted")
})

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
    execution
      .replace(
        "toolchains: [bun, git]\n",
        'toolchains: [bun, git]\npreflight_checks: [{name: baseline, command: "git diff --check"}]\n',
      )
      .replace("tasks: [proof], role", "tasks: [proof, dependent], role"),
  )
  await writeFile(
    join(root, "tasks/0102-dependent.md"),
    "---\nid: dependent\ntitle: Dependent\nworkstream: '0100'\nkind: task\ndepends_on: [proof]\ngated: false\ntouches: [src/dependent.ts]\nstatus: todo\nmerged_as: ''\nchecks: [{name: focused, command: 'git diff --check'}]\n---\n# Dependent\n\n**Steps:**\n1. Implement the dependent.\n\n- **Done when:** `git diff --check` succeeds.\n",
  )
  const architecture = join(root, "ARCHITECTURE.md")
  await writeFile(
    architecture,
    `${await readFile(architecture, "utf8")}\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n| --- | --- | --- | --- |\n| proof | none | git diff --check | baseline |\n| dependent | none | git diff --check | baseline |\n`,
  )
  await gitOk(repository, ["add", "--", "docs/plans/0004-target"])
  await gitOk(repository, ["commit", "-qm", "test: declare a deferred dependent task"])
  return (await gitOk(repository, ["rev-parse", "HEAD"])).trim()
}

/** A stopped checkpoint for the declared plan, in which `dependent` has used its retries of one failure. */
async function deferredDependentRun(repository: string): Promise<void> {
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
    phase: "stopped",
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

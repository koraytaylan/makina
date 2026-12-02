/** Repair review snapshots: reviewer changes invalidate a review, and host snapshot failures are the host's. */
import { afterEach, expect, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { planBranchName } from "@makina/core/checkpoint.ts"
import { gitOk } from "@makina/core/git.ts"
import { completeReport } from "@makina/core/test/developerReport.ts"
import { initTestRepository } from "@makina/core/test/execution.ts"
import { closeRepairFixtures, FAST_RETRIES, fixture } from "./repairCommandFixture.ts"
import { ACCEPT_REPAIR } from "./repairSessionHarness.ts"

afterEach(closeRepairFixtures)

test("review cannot change ignored factory configuration to make admission pass", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  h.setWorker(async (role) => {
    if (role !== "reviewer") {
      return completeReport("Claimed repair complete")
    }
    await writeFile(join(h.root, ".makina/factory.toml"), 'base_branch="other"\n')
    return ACCEPT_REPAIR
  })
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("Reviewer changed the repository")
})

test.each(["unrelated", "factory-owned"])(
  "a stale %s worktree registration does not invalidate the host continuation proof",
  async (kind) => {
    const h = await fixture()
    await h.configure(FAST_RETRIES)
    let stale: string
    if (kind === "unrelated") {
      stale = `${h.root}-stale-worktree`
    } else {
      stale = join(h.root, ".makina/factory/0099-abandoned/wt/plan")
    }
    await gitOk(h.root, ["worktree", "add", "-q", "--detach", stale])
    await rm(stale, { recursive: true, force: true })
    expect(await gitOk(h.root, ["worktree", "list", "--porcelain"])).toContain("prunable")
    await h.invoke()
    const result = JSON.parse((await h.feedback()).content)
    expect(result.error).toBeUndefined()
    expect(result.ok).toBe(true)
  },
)

test.each(["branch ref", "owned worktree commit", "owned worktree untracked bytes", "checkpoint"])(
  "a reviewer that changes an %s invalidates the review",
  async (kind) => {
    const h = await fixture()
    await h.configure(FAST_RETRIES)
    const owned = join(h.root, ".makina/factory/0004-target/wt/plan")
    await gitOk(h.root, ["worktree", "add", "-q", "-b", planBranchName("0004-target"), owned])
    await writeFile(join(owned, "scratch.txt"), "before\n")
    h.setWorker(async (role) => {
      if (role !== "reviewer") {
        return completeReport("Claimed repair complete")
      }
      if (kind === "branch ref") {
        await gitOk(h.root, [
          "branch",
          "-f",
          "makina/0004-target/proof",
          planBranchName("0004-target"),
        ])
      }
      if (kind === "owned worktree commit") {
        await writeFile(join(owned, "fix.txt"), "self-repaired\n")
        await gitOk(owned, ["add", "fix.txt"])
        await gitOk(owned, ["commit", "-qm", "fix: reviewer self-repair"])
      }
      if (kind === "owned worktree untracked bytes") {
        await writeFile(join(owned, "scratch.txt"), "after\n")
      }
      if (kind === "checkpoint") {
        await mkdir(join(h.root, ".makina/factory/0099-orphan"), { recursive: true })
        await writeFile(join(h.root, ".makina/factory/0099-orphan/state.json"), "{}\n")
      }
      return ACCEPT_REPAIR
    })
    if (kind === "branch ref") {
      await gitOk(h.root, ["branch", "makina/0004-target/proof"])
      await gitOk(owned, ["commit", "--allow-empty", "-qm", "chore: run"])
    }
    await h.invoke()
    const result = JSON.parse((await h.feedback()).content)
    expect(result.ok).toBe(false)
    expect(result.error).toContain("Reviewer changed the repository")
  },
)

test("a host snapshot failure during review is reported as the host's, not a role execution failure", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  h.setWorker(async (role) => {
    if (role !== "reviewer") {
      return completeReport("Claimed repair complete")
    }
    // An unreadable untracked file makes the host's own snapshot fail, not the reviewer's turn.
    await writeFile(join(h.root, "unreadable.txt"), "secret\n", { mode: 0 })
    return ACCEPT_REPAIR
  })
  await h.invoke()
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(false)
  expect(result.error).toContain("Host repair snapshot failed")
  expect(result.error).not.toContain("Role execution failed")
})

test.each(["nested commit", "nested tracked edit"])(
  "a reviewer %s inside an untracked nested repository invalidates the review",
  async (kind) => {
    const h = await fixture()
    await h.configure(FAST_RETRIES)
    const nested = join(h.root, "vendor/nested")
    await mkdir(nested, { recursive: true })
    await initTestRepository(nested)
    await writeFile(join(nested, "lib.txt"), "before\n")
    await gitOk(nested, ["add", "lib.txt"])
    await gitOk(nested, ["commit", "-qm", "chore: nested baseline"])
    expect(await gitOk(h.root, ["status", "--porcelain"])).toContain("vendor/")
    h.setWorker(async (role) => {
      if (role !== "reviewer") {
        return completeReport("Claimed repair complete")
      }
      if (kind === "nested commit") {
        await gitOk(nested, ["commit", "--allow-empty", "-qm", "fix: reviewer self-repair"])
      } else {
        await writeFile(join(nested, "lib.txt"), "after\n")
      }
      return ACCEPT_REPAIR
    })
    await h.invoke()
    const result = JSON.parse((await h.feedback()).content)
    expect(result.ok).toBe(false)
    expect(result.error).toContain("Reviewer changed the repository")
  },
)

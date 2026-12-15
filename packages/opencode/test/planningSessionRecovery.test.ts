import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { PlanningPool } from "@makina/core/planningPool.ts"
import { role } from "@makina/core/planningRole.ts"
import type { PlanningState } from "@makina/core/planningState.ts"
import type { PlanningRun } from "@makina/core/planningTypes.ts"
import { createKeyedSerializer } from "@makina/core/sequential.ts"
import { SessionNoReplyError } from "@makina/core/sessionNoReplyError.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { initTestRepository, scratchDirectories } from "@makina/core/test/execution.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"

const scratch = scratchDirectories("makina-plan-recovery-")

function recoveryApi(root: string, tracked: string) {
  let createdCount = 0
  let sawCleanOnAttempt2 = false
  const messages = new Map<string, unknown[]>()
  const api = {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    create: () => {
      createdCount += 1
      return Promise.resolve({ id: `plan-role-${createdCount}` })
    },
    move: () => Promise.resolve(),
    wait: () => Promise.resolve(),
    get: () => Promise.resolve({ directory: root }),
    interrupt: () => Promise.resolve(),
    remove: () => Promise.resolve(),
    environment: () => Promise.resolve(),
    clearEnvironment: () => Promise.resolve(),
    synthetic: () => Promise.resolve(),
    prompt: async (input: { [SESSION_ID_FIELD]: string; id?: string; text?: string }) => {
      const id = input[SESSION_ID_FIELD]
      if (id === "plan-role-1") {
        await writeFile(tracked, "dirty-from-lost-role\n")
        throw new SessionNoReplyError("assistant returned no reply")
      }
      sawCleanOnAttempt2 = (await readFile(tracked, "utf8")) === "clean-content\n"
      const list = messages.get(id) ?? []
      list.push(
        { type: "user", id: input.id ?? "u1", text: input.text ?? "" },
        { type: "assistant", id: "a1", finish: "stop", text: "recovered-ok" },
      )
      messages.set(id, list)
      return { id: input.id }
    },
    context: (input: { [SESSION_ID_FIELD]: string }) =>
      Promise.resolve(messages.get(input[SESSION_ID_FIELD]) ?? []),
  } as unknown as SessionApi
  return { api, stats: () => ({ createdCount, sawCleanOnAttempt2 }) }
}

test("planning role restarts in a fresh session after recoverable loss without aborting siblings and restores write checkouts", async () => {
  const root = await scratch()
  await initTestRepository(root)
  const tracked = join(root, "tracked.txt")
  await writeFile(tracked, "clean-content\n")
  await commitAll(root, "test: seed clean tracked file")

  const harness = recoveryApi(root, tracked)
  const state = {
    api: harness.api,
    owner: { id: "owner-1" },
    bindings: new Map(),
    commits: createKeyedSerializer(),
    tracking: { lifetimes: new Map(), parents: new Map() } as never,
    toolCalling: "code-mode",
    modelExists: () => Promise.resolve(true),
  } as unknown as PlanningState
  const run = {
    record: { directory: root, objective: "recover cleanly" } as never,
    config: { ...parseFactoryConfig(""), agentRetries: 0, agentRetryBackoffMs: 0 },
    models: { architect: "test/arch#high", reviewer: "test/rev#medium" },
    controller: new AbortController(),
    pool: new PlanningPool(2),
    packetFiles: new Set(),
  } as unknown as PlanningRun

  const reply = await role(state, "parent-1", run, {
    title: "Architect: 01-x",
    prompt: "author",
    files: ["tracked.txt"],
  })
  expect(reply).toBe("recovered-ok")
  expect(harness.stats()).toEqual({ createdCount: 2, sawCleanOnAttempt2: true })
  expect(run.controller.signal.aborted).toBe(false)
})

function siblingRecoveryApi(
  root: string,
  paths: { owned: string; siblingCommitted: string; siblingDirty: string },
) {
  let attempt = 0
  let sawRestoredOwned = false
  let sawSiblingCommitted = false
  let sawSiblingDirty = false
  const messages = new Map<string, unknown[]>()
  const api = {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    create: () => {
      attempt += 1
      return Promise.resolve({ id: `plan-sibling-${attempt}` })
    },
    move: () => Promise.resolve(),
    wait: () => Promise.resolve(),
    get: () => Promise.resolve({ directory: root }),
    interrupt: () => Promise.resolve(),
    remove: () => Promise.resolve(),
    environment: () => Promise.resolve(),
    clearEnvironment: () => Promise.resolve(),
    synthetic: () => Promise.resolve(),
    prompt: async (input: { [SESSION_ID_FIELD]: string; id?: string; text?: string }) => {
      const id = input[SESSION_ID_FIELD]
      if (id === "plan-sibling-1") {
        await writeFile(paths.owned, "owned-dirty-lost\n")
        await mkdir(dirname(paths.siblingCommitted), { recursive: true })
        await writeFile(paths.siblingCommitted, "sibling-committed\n")
        await gitOk(root, ["add", "--", paths.siblingCommitted])
        await gitOk(root, [
          "commit",
          "--only",
          "-m",
          "docs(plans): sibling committed while role 1 ran",
          "--",
          paths.siblingCommitted,
        ])
        await writeFile(paths.siblingDirty, "sibling-in-progress\n")
        throw new SessionNoReplyError("assistant returned no reply")
      }
      sawRestoredOwned = (await readFile(paths.owned, "utf8")) === "owned-initial\n"
      sawSiblingCommitted =
        (await readFile(paths.siblingCommitted, "utf8")) === "sibling-committed\n"
      sawSiblingDirty = (await readFile(paths.siblingDirty, "utf8")) === "sibling-in-progress\n"
      const list = messages.get(id) ?? []
      list.push(
        { type: "user", id: input.id ?? "u1", text: input.text ?? "" },
        { type: "assistant", id: "a1", finish: "stop", text: "recovered-sibling-safe" },
      )
      messages.set(id, list)
      return { id: input.id }
    },
    context: (input: { [SESSION_ID_FIELD]: string }) =>
      Promise.resolve(messages.get(input[SESSION_ID_FIELD]) ?? []),
  } as unknown as SessionApi
  return { api, stats: () => ({ sawRestoredOwned, sawSiblingCommitted, sawSiblingDirty }) }
}

test("planning role recovery preserves concurrent sibling commits and uncommitted sibling files", async () => {
  const root = await scratch()
  await initTestRepository(root)
  const owned = join(root, "docs/plans/01-x/PLAN.md")
  const siblingCommitted = join(root, "docs/plans/02-y/tasks/0201.md")
  const siblingDirty = join(root, "docs/plans/02-y/PLAN.md")
  await mkdir(dirname(owned), { recursive: true })
  await mkdir(dirname(siblingDirty), { recursive: true })
  await writeFile(owned, "owned-initial\n")
  await writeFile(siblingDirty, "sibling-initial\n")
  await commitAll(root, "test: seed planning files")

  const harness = siblingRecoveryApi(root, { owned, siblingCommitted, siblingDirty })
  const state = {
    api: harness.api,
    owner: { id: "owner-1" },
    bindings: new Map(),
    commits: createKeyedSerializer(),
    tracking: { lifetimes: new Map(), parents: new Map() } as never,
    toolCalling: "code-mode",
    modelExists: () => Promise.resolve(true),
  } as unknown as PlanningState
  const run = {
    repositoryKey: root,
    record: { directory: root, objective: "preserve siblings" } as never,
    config: { ...parseFactoryConfig(""), agentRetries: 0, agentRetryBackoffMs: 0 },
    models: { architect: "test/arch#high", reviewer: "test/rev#medium" },
    controller: new AbortController(),
    pool: new PlanningPool(2),
    packetFiles: new Set(),
  } as unknown as PlanningRun

  const reply = await role(state, "parent-1", run, {
    title: "Architect: 01-x",
    prompt: "author",
    files: ["docs/plans/01-x/PLAN.md", "docs/plans/01-x/execution/**"],
  })
  expect(reply).toBe("recovered-sibling-safe")
  expect(harness.stats()).toEqual({
    sawRestoredOwned: true,
    sawSiblingCommitted: true,
    sawSiblingDirty: true,
  })
  expect(run.controller.signal.aborted).toBe(false)
})

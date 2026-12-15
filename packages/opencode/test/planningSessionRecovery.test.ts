import { expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { PlanningPool } from "@makina/core/planningPool.ts"
import { role } from "@makina/core/planningRole.ts"
import type { PlanningState } from "@makina/core/planningState.ts"
import type { PlanningRun } from "@makina/core/planningTypes.ts"
import type { KeyedSerializer } from "@makina/core/sequential.ts"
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
    commits: {} as KeyedSerializer,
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

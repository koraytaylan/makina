/** A gate sweep's rows on its card: queued while waiting for a slot, running, then the gate's result. */
import { expect, test } from "bun:test"
import process from "node:process"
import type { AgentReport } from "../src/cardAgents.ts"
import { cardGateRows } from "../src/cardGateAgents.ts"
import { gateSlot, holdGateSlotLimit } from "../src/gateSlots.ts"
import { runGates } from "../src/gates.ts"
import { stageAgents } from "../src/nowViewAgents.ts"
import { pollUntil } from "./timing.ts"

const POLL_ATTEMPTS = 200
const POLL_INTERVAL_MS = 10

/** The row states a gate went through, in order. */
function statesOf(reports: readonly AgentReport[], name: string): string[] {
  return reports.filter((row) => row.id === name).map((row) => row.state)
}

test("a gate waiting for a slot shows queued, then running with its command, then done", async () => {
  using _limit = holdGateSlotLimit(1)
  const reports: AgentReport[] = []
  const rows = cardGateRows((agent) => reports.push(agent))
  const held = await gateSlot()
  try {
    const sweep = runGates([{ name: "lint", command: "true" }], process.cwd(), () => undefined, {
      onProgress: (progress) => rows?.progress(progress),
      onResult: rows?.result,
      onRunning: rows?.running,
    })
    expect(
      await pollUntil(() => statesOf(reports, "lint").includes("queued"), {
        attempts: POLL_ATTEMPTS,
        intervalMs: POLL_INTERVAL_MS,
      }),
    ).toBe(true)
    expect(statesOf(reports, "lint")).toEqual(["queued"])
    held()
    expect((await sweep).every((result) => result.passed)).toBe(true)
  } finally {
    held()
  }
  expect(statesOf(reports, "lint")).toEqual(["queued", "running", "done"])
  expect(reports.every((row) => row.kind === "gate" && row.role === "lint")).toBe(true)
  expect(reports.map((row) => row.note)).toEqual(["waiting for a free gate slot", "true", "true"])
})

test("a failing gate ends failed, and a sweep left open ends its rows stopped or failed", async () => {
  const reports: AgentReport[] = []
  const swept = cardGateRows((agent) => reports.push(agent))
  await runGates(
    [
      { name: "ok", command: "true" },
      { name: "bad", command: "false" },
    ],
    process.cwd(),
    () => undefined,
    {
      onProgress: (progress) => swept?.progress(progress),
      onResult: swept?.result,
      onRunning: swept?.running,
    },
  )
  expect(statesOf(reports, "ok").at(-1)).toBe("done")
  expect(statesOf(reports, "bad").at(-1)).toBe("failed")
  const left = cardGateRows((agent) => reports.push(agent))
  const slowStart = {
    index: 0,
    total: 1,
    kind: "start",
    phase: "gate",
    step: "slow",
    command: "sleep 9",
    gate: { name: "slow", command: "sleep 9" },
  } as const
  left?.running(slowStart)
  const stop = new AbortController()
  stop.abort(new Error("stop requested"))
  left?.settle(stop.signal)
  left?.running(slowStart)
  left?.settle()
  expect(statesOf(reports, "slow")).toEqual(["running", "stopped", "running", "failed"])
})

test("a shared preparation wait keeps its reason in the Now view", () => {
  const reports: AgentReport[] = []
  const rows = cardGateRows((report) => reports.push(report))
  const reason = "waiting for verification of this gate"
  rows?.progress({
    index: 1,
    total: 1,
    phase: "gate",
    kind: "wait",
    step: "lint",
    command: "true",
    gate: { name: "lint", command: "true" },
    output: reason,
  })
  const card = { stage: "gate", at: Date.now(), agents: reports }
  expect(stageAgents(card, Date.now()).agents[0]?.note).toBe(reason)
})

test("with no listener there are no rows", () => {
  expect(cardGateRows(undefined)).toBeUndefined()
})

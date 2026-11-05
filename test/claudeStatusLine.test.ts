import { expect, test } from "bun:test"
import {
  BRIDGE_STATUS_TOOL,
  MAX_STATUS_LINE_CHARACTERS,
  statusUnavailableLine,
} from "../src/claude/bridgeProtocol.ts"
import { parseHostStatusLine, parseToolPayload } from "../src/claude/bridgeReplies.ts"
import { statusLineText } from "../src/claude/statusLine.ts"
import type { RunState } from "../src/dashboardTypes.ts"
import type { FactoryProgressSnapshot } from "../src/factoryProgress.ts"
import { engineBridge, engineFor } from "./claudeBridgeHarness.ts"
import { BRIDGE_TEST_TOKEN } from "./claudeMcpHarness.ts"

/** The progress bar and count a run with two of five tasks done renders. */
const BAR = "████░░░░░░ 2/5"

/** A bell, a control character the status line must print as a space. */
const BELL = "\u0007"

/** The queue's share of a host_status success, as every parsed reply below carries it. */
const QUEUED = { ok: true, queued: 0, closed: false, commands: [] }

/** A run snapshot with two of five tasks done, and any extra fields. */
function snapshot(
  phase: RunState,
  extra: Partial<FactoryProgressSnapshot> = {},
): FactoryProgressSnapshot {
  return { slug: "status-line-run", phase, completed: 2, total: 5, ...extra }
}

/** host_status as the mod reads it, from an engine whose status read is `readStatus`. */
async function hostStatus(readStatus: () => Promise<string | undefined>) {
  const engine = engineFor({ ...engineBridge("/unused-by-this-test"), readStatus })
  const result = await engine(BRIDGE_STATUS_TOOL, { token: BRIDGE_TEST_TOKEN })
  return parseHostStatusLine(parseToolPayload(result))
}

test("control characters in a failed run's cause keep the status line on one printable line", () => {
  const reason = `git push failed:\nfatal\n${BELL}red`
  expect(statusLineText(snapshot("failed", { reason }))).toBe(
    `failed · ${BAR} · git push failed: fatal  red`,
  )
})

test("control characters in a status the engine cannot read keep it on one printable line", () => {
  expect(statusUnavailableLine(`checkpoint\nis${BELL}unreadable`)).toBe(
    "status unavailable: checkpoint is unreadable",
  )
})

test("host_status carries no line when the session has no run", async () => {
  expect(await hostStatus(() => Promise.resolve(undefined))).toEqual({
    ok: true,
    statusLine: undefined,
  })
})

test("host_status carries a run's line as the engine reads it", async () => {
  expect(await hostStatus(() => Promise.resolve(`running · ${BAR}`))).toEqual({
    ok: true,
    statusLine: `running · ${BAR}`,
  })
})

test("host_status answers a failed status read as unavailable with no line", async () => {
  expect(await hostStatus(() => Promise.reject(new Error("checkpoint is unreadable")))).toEqual({
    ok: true,
    unavailable: "status unavailable: an unexpected error occurred",
  })
})

test("a host_status reply with both a line and an unavailable text is refused as malformed", () => {
  expect(() =>
    parseHostStatusLine({ ...QUEUED, statusLine: "running", unavailable: "status unavailable" }),
  ).toThrow("a result in an unexpected shape")
})

test("a host_status reply whose unavailable text is not bounded text is refused as malformed", () => {
  for (const unavailable of [true, "x".repeat(MAX_STATUS_LINE_CHARACTERS + 1)]) {
    expect(() => parseHostStatusLine({ ...QUEUED, statusLine: null, unavailable })).toThrow(
      "a result in an unexpected shape",
    )
  }
})

test("a host_status reply whose line is over the bound or missing is refused as malformed", () => {
  for (const statusLine of ["x".repeat(MAX_STATUS_LINE_CHARACTERS + 1), undefined, false]) {
    expect(() => parseHostStatusLine({ ...QUEUED, statusLine })).toThrow(
      "a result in an unexpected shape",
    )
  }
})

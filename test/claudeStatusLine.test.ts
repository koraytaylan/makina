import { expect, test } from "bun:test"
import { statusUnavailableLine } from "../src/claude/bridgeProtocol.ts"
import { statusLineText } from "../src/claude/statusLine.ts"
import { PRODUCT_NAME } from "../src/commandText.ts"
import type { RunState } from "../src/dashboardTypes.ts"
import type { FactoryProgressSnapshot } from "../src/factoryProgress.ts"

/** The progress bar and count a run with two of five tasks done renders. */
const BAR = "████░░░░░░ 2/5"

/** A bell, a control character the status line must print as a space. */
const BELL = "\u0007"

/** A run snapshot with two of five tasks done, and any extra fields. */
function snapshot(
  phase: RunState,
  extra: Partial<FactoryProgressSnapshot> = {},
): FactoryProgressSnapshot {
  return { slug: "status-line-run", phase, completed: 2, total: 5, ...extra }
}

test("control characters in a failed run's cause keep the status line on one printable line", () => {
  const reason = `git push failed:\nfatal\n${BELL}red`
  expect(statusLineText(snapshot("failed", { reason }))).toBe(
    `${PRODUCT_NAME}: failed · ${BAR} · git push failed: fatal  red`,
  )
})

test("control characters in a status the engine cannot read keep it on one printable line", () => {
  expect(statusUnavailableLine(`checkpoint\nis${BELL}unreadable`)).toBe(
    `${PRODUCT_NAME}: status unavailable: checkpoint is unreadable`,
  )
})

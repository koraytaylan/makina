/** The same waiting and working blocks drive both hosts' cadence and panel-open reasons. */
import { expect, setSystemTime, test } from "bun:test"
import { bandReadingFromView } from "@makina/claude/bandModel.ts"
import { nowView } from "@makina/core/nowView.ts"
import { openDecision } from "@makina/core/nowViewOpen.ts"
import { WAITING_FOR_CHAT_NOTE } from "@makina/core/planningCard.ts"
import { inputs, NOW, plan, reading, record, task } from "@makina/core/test/nowViewFixture.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import {
  IDLE_REFRESH_INTERVAL_MS,
  REFRESH_INTERVAL_MS,
  startFooterPoll,
} from "@makina/opencode/footerPoll.ts"
import { WORK_LOOK_INTERVAL_MS } from "@makina/opencode/footerWork.ts"
import { openRunPanelAtLook, RUN_PANEL_NAME } from "@makina/opencode/runPanel.ts"
import { FOOTER_SESSION, footerHarness } from "@makina/opencode/test/tuiProgressFixture.ts"

const POLL = { attempts: 100, intervalMs: 5 }
const BRANCH = "plans/usage"
const SLUG = "0001-a"
const approval = inputs({
  plans: [plan(SLUG, { staged: true, planningBranch: BRANCH, tasks: [task("t1")] })],
  intake: [record("128", { state: "ready", branch: BRANCH, plans: [SLUG] })],
  settings: { delivers: false, selection: "x", approves: "automatic" },
  watch: { kind: "on" },
})
const planning = reading({ kind: "planning", note: WAITING_FOR_CHAT_NOTE })
const transitions = [
  [
    "chat planning",
    nowView(inputs({ workCards: [planning] }), NOW),
    nowView(inputs({ workCards: [{ ...planning, note: "Writing the plan" }] }), NOW),
  ],
  [
    "automatic approval",
    nowView(approval, NOW),
    nowView({ ...approval, approving: [BRANCH] }, NOW),
  ],
] as const

export function nowPaceScenarios(): void {
  for (const [name, waiting, working] of transitions) {
    test(`${name} uses quiet cadence until work starts, which opens the panel and restores live cadence in both hosts`, async () => {
      const harness = footerHarness()
      harness.load.mockResolvedValue(undefined)
      harness.work.mockResolvedValue(waiting)
      const stop = startFooterPoll("repo", FOOTER_SESSION, {
        progress: () => undefined,
        work: (view) => {
          if (view !== undefined) {
            openRunPanelAtLook(harness.context, view.opens)
          }
        },
      })
      try {
        expect(await pollUntil(() => harness.delay() === IDLE_REFRESH_INTERVAL_MS, POLL)).toBe(true)
        const quiet = bandReadingFromView(waiting)
        expect(quiet.pace).toBe("quiet")
        expect(quiet.opens).toEqual([])
        expect(harness.panel.opens).toEqual([])
        const first = openDecision(undefined, quiet.opens)
        expect(first.open).toBe(false)
        harness.work.mockResolvedValue(working)
        setSystemTime(new Date(Date.now() + WORK_LOOK_INTERVAL_MS + 1))
        harness.tick()
        expect(await pollUntil(() => harness.delay() === REFRESH_INTERVAL_MS, POLL)).toBe(true)
        const live = bandReadingFromView(working)
        expect(live.pace).toBe("live")
        expect(harness.panel.opens).toEqual([RUN_PANEL_NAME])
        expect(live.opens).toEqual([`${working.blocks[0]?.id}|work`])
        expect(openDecision(first.memory, live.opens).open).toBe(true)
      } finally {
        stop()
        setSystemTime()
        harness.restore()
      }
    })
  }
}

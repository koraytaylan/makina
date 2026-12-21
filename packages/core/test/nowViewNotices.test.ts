/**
 * What happens to a role's turn without moving its card's stage, on the Now view: a provider wait, a
 * recovery step or how long the turn has run reaches the card's log, for a task, a repair and a
 * planning alike.
 */
import { expect, test } from "bun:test"
import { parseFactoryConfig } from "../src/config.ts"
import type { FactoryDeps, TaskCardEvent } from "../src/factoryTypes.ts"
import { nowView } from "../src/nowView.ts"
import { loadNowView } from "../src/nowViewLoad.ts"
import type { NowView } from "../src/nowViewTypes.ts"
import { openPlanningView } from "../src/planningOperation.ts"
import { recordedStage, type StageRecord } from "../src/stageRecord.ts"
import { taskTurnOptions } from "../src/taskRunState.ts"
import { cardsOf, inputs, NOW, plan, saved, stage, task } from "./nowViewFixture.ts"
import { fixture, registerPlanningBranchFixtures } from "./planningBranchFixture.ts"
import { pollUntil } from "./timing.ts"

registerPlanningBranchFixtures()

const POLLS = { attempts: 500, intervalMs: 10 }
const SLUG = "0001-a"
const WAITED_MS = 600_000

test("a task role's provider wait and long turn reach its card's log", () => {
  let record: StageRecord = { cards: { t1: stage("develop") }, recent: [] }
  const deps = {
    config: parseFactoryConfig(""),
    root: "/repo",
    plan: { slug: SLUG },
    drivenTask: "t1",
    onTaskStage: (event: TaskCardEvent) => {
      record = recordedStage(record, event)
    },
    log: () => undefined,
    api: { synthetic: () => Promise.resolve() },
    ...Object.fromEntries([["invokingSessionID", "chat"]]),
  } as unknown as FactoryDeps
  const options = taskTurnOptions(deps, "developer", "Developer turn")
  options.onNotice?.("provider quota exhausted; waiting until the limit resets")
  options.onWait?.(WAITED_MS)
  const view = nowView(
    inputs({
      plans: [
        plan(SLUG, {
          execution: "running",
          checkpoint: saved(SLUG, { phase: "running" }),
          tasks: [task("t1", { status: "in_progress", stage: "develop" })],
        }),
      ],
      runs: [{ slug: SLUG, record }],
    }),
    NOW,
  )
  const log = view.blocks.flatMap((block) => cardsOf(block, "working")).flatMap((card) => card.log)
  expect(log.join("\n")).toContain("Developer turn: provider quota exhausted")
  expect(log.join("\n")).toContain("Developer turn still running after ")
})

test("a planning role's notice reaches the planning card's log", async () => {
  const root = await fixture()
  const planning = await openPlanningView(root, "Build math", { kind: "loading" }, () => undefined)
  planning.note("Builder: provider rate limit; retrying in 30s")
  let view: NowView = await loadNowView(root, { work: undefined })
  await pollUntil(async () => {
    view = await loadNowView(root, { work: undefined })
    return JSON.stringify(view).includes("retrying in 30s")
  }, POLLS)
  expect(JSON.stringify(view)).toContain("Builder: provider rate limit; retrying in 30s")
  await planning.end()
})

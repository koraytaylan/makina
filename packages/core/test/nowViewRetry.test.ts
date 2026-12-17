import { expect, test } from "bun:test"
import { taskState } from "../src/checkpoint.ts"
import { nowView } from "../src/nowView.ts"
import { MAX_RETRIES_PER_FAILURE, recordRetry } from "../src/taskRetryHistory.ts"
import { COMMIT_OID_LENGTH } from "./checkpointFixtures.ts"
import { cardsOf, inputs, NOW, only, plan, saved, section, task } from "./nowViewFixture.ts"

test("a spent retry is replaced by repair guidance on the card and its sibling row", () => {
  const slug = "0001-a"
  const checkpoint = saved(slug, { phase: "failed", failureReason: "Task failure" })
  const tasks = [task("first", { status: "failed" }), task("second", { status: "failed" })]
  for (const { id } of tasks) {
    const state = taskState(checkpoint, id)
    state.stage = "failed"
    state.failureReason = `${id} gate failed`
    for (let attempt = 0; attempt < MAX_RETRIES_PER_FAILURE; attempt += 1) {
      recordRetry(state)
    }
  }
  const block = only(
    nowView(inputs({ plans: [plan(slug, { execution: "failed", checkpoint, tasks })] }), NOW),
  )
  const [card] = cardsOf(block, "needs-you")
  const failed = section(block, "failed")
  expect(block.sentence).toContain(`/makina-repair ${slug}`)
  expect(card?.actions.map(({ kind }) => kind)).toEqual(["log"])
  expect(failed?.kind === "rows" && failed.rows[0]?.actions).toEqual([])
  expect(failed?.kind === "rows" && failed.rows[0]?.note).toContain("already been retried")
})

test("a possible change from a landed dependency leaves a conditional retry on the failed card", () => {
  const slug = "0001-a"
  const checkpoint = saved(slug, { phase: "failed" })
  const state = taskState(checkpoint, "dependent")
  state.branch = "makina/0001-a/dependent"
  state.stage = "failed"
  state.failureReason = "gate failed"
  for (let attempt = 0; attempt < MAX_RETRIES_PER_FAILURE; attempt += 1) {
    recordRetry(state)
  }
  const prerequisite = taskState(checkpoint, "prerequisite")
  prerequisite.stage = "done"
  prerequisite.landingOid = "a".repeat(COMMIT_OID_LENGTH)
  const tasks = [
    task("dependent", { status: "failed", dependsOn: ["prerequisite"] }),
    task("prerequisite", { status: "done" }),
  ]
  const [card] = cardsOf(
    only(nowView(inputs({ plans: [plan(slug, { execution: "failed", checkpoint, tasks })] }), NOW)),
    "needs-you",
  )
  expect(card?.actions.map(({ kind }) => kind)).toContain("retry")
  expect(card?.cause).toContain(
    "Retry checks whether a landed prerequisite changes the task's inputs.",
  )
})

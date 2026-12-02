/** A plan in review on the OpenCode dashboard: its label and reason, and no run or stop it offers. */
import { afterEach, expect, test } from "bun:test"
import type { Checkpoint } from "@makina/core/checkpointTypes.ts"
import { READABLE_TOAST_DURATION_MS } from "../src/tuiCommand.ts"
import {
  disposeDashboardHarness,
  fixture,
  packet,
  renderDashboard,
  root,
  SLUG,
  waitFrame,
} from "./tuiDashboardHarness.tsx"
import { recordingRunServices, servePlans, settle } from "./tuiDashboardHelpers1.tsx"

afterEach(disposeDashboardHarness)

const URL = "https://github.com/owner/name/pull/7"
/** Hex digits of a full SHA-1 object id. */
const SHA1_HEX_LENGTH = 40

/** The fixture plan's run, in review: its request delivered and awaiting a merge. */
function reviewCheckpoint(): Checkpoint {
  return {
    slug: SLUG,
    planDir: `docs/plans/${SLUG}`,
    baseBranch: "main",
    base: "c".repeat(SHA1_HEX_LENGTH),
    phase: "review",
    planBranch: `plan/${SLUG}`,
    integrationWorktree: `${root}/wt`,
    startedAt: 0,
    updatedAt: 0,
    tasks: {},
    delivery: {
      forge: "github",
      number: 7,
      url: URL,
      branch: `plan/${SLUG}`,
      head: "a".repeat(SHA1_HEX_LENGTH),
      rounds: 0,
    },
  }
}

test("a plan in review shows its request, offers no stop, and its run key says why it cannot run", async () => {
  await fixture([packet("a", "Ash")])
  await servePlans((plans) =>
    plans.map((plan) => ({ ...plan, execution: "in review", checkpoint: reviewCheckpoint() })),
  )
  const harness = await renderDashboard()
  await waitFrame(`Execution: in review · Awaiting the merge of ${URL}`)
  expect(harness.enabled("stop")).toBe(false)
  const services = recordingRunServices(harness)
  harness.run("run")
  await settle()
  expect(services.created).not.toHaveBeenCalled()
  expect(services.sent).toEqual([])
  expect(services.toasts).toEqual([
    expect.objectContaining({
      title: "In review",
      message: `${SLUG} is in review: awaiting the merge of ${URL}`,
      variant: "info",
      duration: READABLE_TOAST_DURATION_MS,
    }),
  ])
})

/** Plan dependencies on the OpenCode dashboard: a note on the row, and the detail page's Needs and Unblocks. */
import { afterEach, expect, test } from "bun:test"
import {
  disposeDashboardHarness,
  fixture,
  packet,
  renderDashboard,
  SLUG,
  waitFrame,
} from "./tuiDashboardHarness.tsx"
import { servePlans } from "./tuiDashboardHelpers1.tsx"

afterEach(disposeDashboardHarness)

const USER = "0002-user"
const WAITING_DETAIL = `${SLUG} is 'todo'`

/** The fixture plan, and a plan that waits on it and on a plan with no directory. */
async function serveChain() {
  await servePlans((plans) => [
    {
      ...plans[0],
      slug: USER,
      dependencies: [
        { dep: SLUG, state: "waiting", detail: WAITING_DETAIL },
        { dep: "0000-gone", state: "missing", detail: "0000-gone: no plan directory" },
      ],
      dependencyBlockers: [WAITING_DETAIL, "0000-gone: no plan directory"],
    },
    ...plans,
  ])
}

test("a plan that has dependencies names what it needs, each with its mark and why it waits", async () => {
  await fixture([packet("a", "Ash")])
  await serveChain()
  await renderDashboard()
  const frame = await waitFrame(["Needs:", `○ ${SLUG}`])
  expect(frame).toContain("Needs:")
  expect(frame).toContain(WAITING_DETAIL)
  expect(frame).toContain("✗ 0000-gone")
  expect(frame).toContain("needs 0001 ○")
})

test("the plan it waits on names it as unblocked by it", async () => {
  await fixture([packet("a", "Ash")])
  await serveChain()
  const harness = await renderDashboard()
  harness.run("plan.next")
  const frame = await waitFrame("Unblocks:")
  expect(frame).toContain(USER)
  expect(frame).toContain("unblocks 0002")
})

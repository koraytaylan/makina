/** The quiet parts of the Now view: nothing running, the watch, the lists under the blocks, and the view as data. */
import { expect, test } from "bun:test"
import { nowView } from "../src/nowView.ts"
import { MAX_NEXT_ITEMS } from "../src/nowViewBounds.ts"
import { emptyNowView } from "../src/nowViewEmpty.ts"
import { failedPlan, inputs, labelsOf, NOW, plan, record, section, task } from "./nowViewFixture.ts"

const LOOK_IN_MS = 42_000

test("nothing running and no watch says so, and what to do next", () => {
  const view = nowView(inputs(), NOW)
  expect(view.state).toBe("idle")
  expect(view.blocks).toEqual([])
  expect(view.idle).toEqual({ headline: "Nothing is running.", lines: ["The watch is off."] })
  expect(view.hint).toBe("Start a plan, or turn on the watch.")
  expect(view.band).toBeUndefined()
  expect(view.watch).toEqual({ kind: "off", text: "" })
})

test("nothing running under a watch says what it watches, when it looks next and what it last did", () => {
  const view = nowView(
    inputs({
      watch: {
        kind: "on",
        since: NOW,
        now: "waiting for work",
        last: "read #128",
        nextLookAt: NOW + LOOK_IN_MS,
      },
      settings: { delivers: false, selection: "GitHub issues of owner/name labeled makina" },
    }),
    NOW,
  )
  expect(view.state).toBe("watching")
  expect(view.idle?.lines).toEqual([
    "Watching GitHub issues of owner/name labeled makina · waiting for work · next look in 42s",
    "Last: read #128",
  ])
  expect(view.watch.kind).toBe("on")
})

test("a watch scoped to one item names the item, and the other watch states say what is wrong", () => {
  const scoped = nowView(inputs({ watch: { kind: "on", item: "128" } }), NOW)
  expect(scoped.watch.text).toBe("Implementing #128")
  const resumes = nowView(inputs({ watch: { kind: "resumes", since: NOW } }), NOW)
  expect(resumes.watch.kind).toBe("resumes")
  expect(resumes.idle?.lines).toEqual(["The watch was on and resumes when the host starts."])
  const unverified = nowView(
    inputs({ watch: { kind: "unverified", cause: "lock has no owner" } }),
    NOW,
  )
  expect(unverified.watch.text).toBe("The watch cannot be verified: lock has no owner")
  const unreadable = nowView(inputs({ watch: { kind: "unreadable", cause: "bad record" } }), NOW)
  expect(unreadable.watch.text).toBe("The watch cannot be read: bad record")
})

test("the plans to start next, those that wait on others and those a delivered request holds", () => {
  const view = nowView(
    inputs({
      plans: [
        plan("0001-a", { tasks: [task("t1")] }),
        plan("0002-b", { tasks: [task("t1")], dependencyBlockers: ["0001-a is not complete"] }),
        plan("0003-c", { execution: "in review", tasks: [task("t1", { status: "done" })] }),
        plan("0004-d", { execution: "complete", status: "completed" }),
      ],
      work: { service: "GitHub", selection: "x", items: [], more: 0 },
    }),
    NOW,
  )
  expect(view.blocks).toEqual([])
  expect(labelsOf(view, "next")).toEqual(["Plan 0001-a"])
  const next = section(view, "next")
  expect(next?.kind === "rows" && next.rows[0]?.actions).toEqual([
    { kind: "start", label: "start", primary: false, plan: "0001-a" },
  ])
  expect(labelsOf(view, "blocked")).toEqual(["Plan 0002-b"])
  expect(labelsOf(view, "waiting")).toEqual(["0003-c"])
  expect(view.counts).toEqual({ plans: 4, items: 0 })
})

test("a plan an item owns carries the item on its rows", () => {
  const view = nowView(
    inputs({
      plans: [plan("0001-a", { tasks: [task("t1")] })],
      intake: [record("128", { plans: ["0001-a"] })],
    }),
    NOW,
  )
  const next = section(view, "next")
  expect(next?.kind === "rows" && next.rows[0]?.item).toBe("128")
})

test("Up Next keeps the oldest ready plans when the dashboard supplies the newest first", () => {
  const plans = [plan("0004-d"), plan("0003-c"), plan("0002-b"), plan("0001-a")]
  const view = nowView(inputs({ plans }), NOW)
  expect(labelsOf(view, "next")).toEqual(["Plan 0001-a", "Plan 0002-b", "Plan 0003-c"])
  expect(section(view, "next")).toMatchObject({ count: MAX_NEXT_ITEMS + 1, more: 1 })
})

test("a scoped watch lists its resumable plan before its fresh plan and leaves other starts to you", () => {
  const resumed = failedPlan("0003-c")
  const view = nowView(
    inputs({
      plans: [plan("0002-b"), resumed, plan("0001-a")],
      intake: [record("128", { plans: ["0002-b", resumed.slug] })],
      watch: { kind: "on", item: "128" },
    }),
    NOW,
  )
  expect(labelsOf(view, "next")).toEqual(["Plan 0003-c", "Plan 0002-b"])
  const next = section(view, "next")
  expect(next?.kind === "rows" && next.rows[0]).toMatchObject({
    plan: resumed.slug,
    note: "eligible to resume",
    actions: [],
  })
  expect(labelsOf(view, "manual-start")).toEqual(["Plan 0001-a"])
})

test("the view is plain data: it survives a round trip through JSON", () => {
  const view = nowView(
    inputs({
      plans: [
        plan("0001-a", { execution: "running", tasks: [task("t1", { status: "in_progress" })] }),
      ],
      watch: { kind: "on" },
    }),
    NOW,
  )
  expect(JSON.parse(JSON.stringify(view))).toEqual(view)
  expect(JSON.parse(JSON.stringify(emptyNowView))).toEqual(emptyNowView)
  expect(emptyNowView.blocks).toEqual([])
  expect(emptyNowView.idle?.headline).toBe("Nothing is running.")
})

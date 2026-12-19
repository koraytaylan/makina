import { expect, test } from "bun:test"
import { parseFactoryConfig } from "../src/config.ts"
import { MAX_TRACKER_LOOKS, trackerLook } from "../src/dashboardTracker.ts"
import { loadDashboardWork, MAX_WORK_ITEMS } from "../src/dashboardWork.ts"
import { nowView } from "../src/nowView.ts"
import { MAX_NEXT_ITEMS } from "../src/nowViewBounds.ts"
import { mapSequentially } from "../src/sequential.ts"
import { scratchDirectories } from "./execution.ts"
import { scriptedSource } from "./intakeFixture.ts"
import { inputs, NOW, section } from "./nowViewFixture.ts"

const scratch = scratchDirectories("makina-tracker-")

test("dashboard looks keep only display fields and evict the least recently used selection", async () => {
  const root = await scratch()
  const item = { key: "1", title: "First", url: "https://example.org/1" }
  const source = scriptedSource([{ ...item, body: "Only intake needs the description" }])
  const requests: string[] = []
  const config = parseFactoryConfig("")
  const look = (title: string) =>
    trackerLook(
      {
        root,
        config: {
          ...config,
          source: { kind: "github", title, labels: ["work"], approve: "manual" },
        },
      },
      {
        target: { ...source.target, location: "GitHub" },
        connect: () => {
          requests.push(title)
          return Promise.resolve(source)
        },
      },
      { now: 0 },
    )
  const titles = Array.from({ length: MAX_TRACKER_LOOKS }, (_, i) => String(i))
  const results = await mapSequentially(titles, look)
  expect(results[0]?.items).toEqual([item])
  await look("0")
  await look("new")
  await look("0")
  await look("1")
  expect(requests).toEqual([...titles, "new", "1"])
})

test("Up next keeps tracker order and counts available items even when blocked records fill the queue", async () => {
  const root = await scratch()
  const keys = ["87", "24", "39", "16"]
  const source = scriptedSource(
    keys.map((key) => ({ key, title: key, url: `https://example.org/${key}`, body: "" })),
  )
  const target = { ...source.target, location: "GitHub" }
  const work = await loadDashboardWork(root, {
    config: {
      ...parseFactoryConfig(""),
      source: { kind: "github", approve: "manual", labels: ["work"] },
    },
    tracker: Promise.resolve({ target, connect: () => Promise.resolve(source) }),
    intakeRecords: Array.from({ length: MAX_WORK_ITEMS }, (_, i) => ({
      ...source.target,
      key: `old-${i}`,
      state: "blocked",
      cause: "needs input",
      attempts: 1,
      title: "Old",
      url: "https://example.org/old",
      digest: source.target.tracker,
    })),
  })
  expect(work?.items).toHaveLength(MAX_WORK_ITEMS)
  expect(work?.items.every((item) => item.state === "blocked")).toBe(true)
  expect(work?.more).toBe(keys.length)
  const next = section(nowView(inputs({ work, watch: { kind: "on" } }), NOW), "next")
  expect(next?.kind === "rows" && next.rows.map((row) => row.item)).toEqual(
    keys.slice(0, MAX_NEXT_ITEMS),
  )
  expect(next?.more).toBe(keys.length - MAX_NEXT_ITEMS)
})

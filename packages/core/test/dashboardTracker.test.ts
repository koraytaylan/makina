import { expect, test } from "bun:test"
import { parseFactoryConfig } from "../src/config.ts"
import { MAX_TRACKER_LOOKS, trackerLook } from "../src/dashboardTracker.ts"
import { mapSequentially } from "../src/sequential.ts"
import { scratchDirectories } from "./execution.ts"
import { scriptedSource } from "./intakeFixture.ts"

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

/** What a started watch says of a tracker source: its items are read, never planned. */
import { expect, test } from "bun:test"
import { startedText } from "../src/watchCommand.ts"
import { parsedLines } from "./configRefusal.ts"

/** The settings of a GitHub source with the given approval. */
function trackerSettings(approve: "manual" | "automatic") {
  return parsedLines(
    'base_branch = "main"',
    "[github]",
    'token_env = "WATCH_TOKEN"',
    'repository = "acme/widgets"',
    "[source]",
    'kind = "github"',
    `approve = "${approve}"`,
    'labels = ["ready"]',
  )
}

const TAKES =
  'Makina watch started: it takes GitHub issues of acme/widgets labelled "ready", reads each with its sub-items and adds what each needs as a comment'
const ENDS =
  "and implements them, lands each finished plan on main, and looks for work every 60 s until /makina-watch stop or /makina-stop ends it."

test("a watch over a tracker says it reads each item and starts work with no approval", () => {
  expect(startedText(trackerSettings("automatic"))).toBe(
    `${TAKES} (work on each starts with no approval), ${ENDS}`,
  )
})

test("a watch over a tracker under manual approval says a person approves each read item", () => {
  expect(startedText(trackerSettings("manual"))).toBe(
    `${TAKES} (a person approves each read item with /makina-approve), ${ENDS}`,
  )
})

test("a watch over the plan records says it implements the approved plans", () => {
  expect(startedText(parsedLines('base_branch = "main"'))).toBe(
    "Makina watch started: it implements the approved plans, lands each finished plan on main, and looks for work every 60 s until /makina-watch stop or /makina-stop ends it.",
  )
})

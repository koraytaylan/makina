/**
 * The dashboard pane's tree must never put a Button inside a Text: Claude Code refuses such a tree
 * ("a tree Pane refuses: Button inside an inline element") and the pane goes blank. A finished
 * failed task with a plan draws both its press on the title and its retry button, the case that
 * used to nest the title's Button inside a Text.
 */

import { expect, test } from "bun:test"

import { dashboardPaneTree } from "../src/dashboardPaneView.tsx"
import type { ModElement } from "../src/modTypes.js"
import { shownOver } from "./claudeDashboardPaneFixtures.ts"
import { drawnForms, RECORDING_PRESSABLE_ELEMENTS } from "./claudeModUiHarness.ts"
import { paneNowOf } from "./claudePaneNowLayout.ts"
import {
  approvalView,
  failedView,
  gatesView,
  implementingView,
  readingView,
  watchingView,
} from "./claudePaneNowScenes.ts"

/** The width the nesting test draws at. */
const PANE_COLUMNS = 80

/** Every element under `node` whose type is `Button`, reached through `Text` children only. */
function buttonsUnderText(node: unknown, underText = false): string[] {
  if (typeof node === "function") {
    return buttonsUnderText(node(), underText)
  }
  if (Array.isArray(node)) {
    return node.flatMap((child) => buttonsUnderText(child, underText))
  }
  if (node === null || typeof node !== "object" || !("type" in node)) {
    return []
  }
  const element = node as ModElement & { type: string; children?: unknown; props?: unknown }
  const found: string[] = []
  if (element.type === "Button" && underText) {
    found.push("Button")
  }
  const inText = underText || element.type === "Text"
  return [
    ...found,
    ...buttonsUnderText(element.children, inText),
    ...buttonsUnderText(element.props, inText),
  ]
}

test("no state of the Now tab draws a Button inside a Text, the press on a card's title beside its action buttons included", () => {
  for (const make of [
    readingView,
    approvalView,
    implementingView,
    gatesView,
    failedView,
    watchingView,
  ]) {
    const now = paneNowOf(make())
    const tree = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, shownOver(now), {
      frame: 0,
      columns: PANE_COLUMNS,
      openDetail: () => undefined,
      action: () => undefined,
    })
    expect(buttonsUnderText(tree)).toEqual([])
  }
  const failed = paneNowOf(failedView())
  const tree = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, shownOver(failed), {
    frame: 0,
    columns: PANE_COLUMNS,
    openDetail: () => undefined,
    action: () => undefined,
  })
  const forms = drawnForms(tree)
  expect(forms.some((props) => props.key === "card-0001-a-t4")).toBe(true)
  expect(forms.map((props) => props.label).filter((label) => label !== undefined)).toEqual([
    "resume",
    "retry 03",
    "open its log",
  ])
})

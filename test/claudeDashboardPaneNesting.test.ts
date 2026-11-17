/**
 * The dashboard pane's tree must never put a Button inside a Text: Claude Code refuses such a tree
 * ("a tree Pane refuses: Button inside an inline element") and the pane goes blank. A finished
 * failed task with a plan draws both its press on the title and its retry button, the case that
 * used to nest the title's Button inside a Text.
 */

import { expect, test } from "bun:test"
import { dashboardPaneModel } from "../src/claude/dashboardPane.ts"
import { dashboardPaneTree } from "../src/claude/dashboardPaneView.tsx"
import type { ModElement } from "../src/claude/modTypes.js"
import { dashboardTask, planFixture } from "./claudeDashboardPaneFixtures.ts"
import { RECORDING_PRESSABLE_ELEMENTS } from "./claudeModUiHarness.ts"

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

test("a failed task's title press and retry button are drawn beside each other, never a Button inside a Text", () => {
  const plan = planFixture({
    slug: "0001-add-widget",
    execution: "running",
    tasks: [dashboardTask({ id: "T1", title: "Build the widget", status: "failed" })],
  })
  const model = dashboardPaneModel([plan], {})
  const tree = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, model, {
    frame: 0,
    columns: 80,
    openDetail: () => undefined,
    retryTask: () => undefined,
  })
  // The fixture's failed task is listed under DONE with both buttons drawn.
  expect(JSON.stringify(tree)).toContain("retry")
  expect(buttonsUnderText(tree)).toEqual([])
})

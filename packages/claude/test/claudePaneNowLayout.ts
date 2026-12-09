/**
 * What the Now pane suites share: an element table that keeps every element's props, the flow layout that
 * turns a drawn tree into text lines (so a test can state a drawing as whole lines), and the pane and band
 * a view makes on the wire. The layout is the test's own approximation of the surface: a column stacks its
 * children, a row sets them side by side, `space-between` pushes the last child to the right edge, a border
 * draws a frame, and a button draws as `[ label ]`.
 */
import { displayWidth } from "@makina/core/dashboardWaveLabels.ts"
import { nowView } from "@makina/core/nowView.ts"
import type { NowViewInputs } from "@makina/core/nowViewInputs.ts"
import type { NowView } from "@makina/core/nowViewTypes.ts"
import { NOW } from "@makina/core/test/nowViewFixture.ts"
import { dashboardPaneTree } from "../src/dashboardPaneView.tsx"
import type { ModElement, ModElements } from "../src/modTypes.js"
import { paneNowParts } from "../src/paneNow.ts"
import { assemblePaneNow, type PaneNow } from "../src/paneNowAssemble.ts"
import type { PaneQueueHead, PaneQueueItem } from "../src/paneNowModel.ts"

/** An element table whose Box, Text and Button keep their props and children. */
const LAYOUT_ELEMENTS = Object.fromEntries(
  (["Box", "Text", "Button"] as const).map((name) => [
    name,
    (props: Record<string, unknown> | null) =>
      ({ type: name, props: props ?? {}, children: props?.children }) as ModElement,
  ]),
) as ModElements

/** The same table without a Button, as a surface that draws no buttons hands it. */
const BUTTONLESS_ELEMENTS = Object.fromEntries(
  Object.entries(LAYOUT_ELEMENTS).filter(([name]) => name !== "Button"),
) as ModElements

interface Laid {
  readonly type: string
  readonly props: Record<string, unknown>
  readonly children: unknown
}

/** The text a node holds inline, through nested texts and arrays. */
function inlineText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node)
  }
  if (typeof node === "function") {
    return inlineText(node())
  }
  if (Array.isArray(node)) {
    return node.map(inlineText).join("")
  }
  if (node !== null && typeof node === "object" && "children" in node) {
    const laid = node as Laid
    if (laid.type === "Button" && laid.props.label !== undefined) {
      return `[ ${String(laid.props.label)} ]`
    }
    return inlineText(laid.children)
  }
  return ""
}

/** A children value as the list of its nodes, flattened. */
function nodesOf(children: unknown): unknown[] {
  if (Array.isArray(children)) {
    return children.flatMap(nodesOf)
  }
  if (typeof children === "function") {
    return nodesOf(children())
  }
  if (children === null || children === undefined || children === false) {
    return []
  }
  return [children]
}

function pad(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - displayWidth(text)))
}

/** The blocks of one line each set side by side, wrapped onto further lines where they exceed `width`. */
function wrapped(blocks: string[][], gap: number, width: number): string[] {
  const lines: string[] = []
  let line = ""
  for (const [text = ""] of blocks) {
    let next = text
    if (line !== "") {
      next = `${line}${" ".repeat(gap)}${text}`
    }
    if (displayWidth(next) > width && line !== "") {
      lines.push(line)
      line = text
    } else {
      line = next
    }
  }
  return [...lines, line]
}

/** Sets blocks of lines side by side, `gap` blanks apart; the last is pushed right when `between`. */
function beside(blocks: string[][], gap: number, between: boolean, width: number): string[] {
  const height = Math.max(0, ...blocks.map((block) => block.length))
  const lines: string[] = []
  for (let index = 0; index < height; index += 1) {
    const cells = blocks.map((block) => block[index] ?? "")
    if (between && cells.length > 1) {
      const last = cells.at(-1) ?? ""
      const first = cells.slice(0, -1).join(" ".repeat(gap))
      const room = width - displayWidth(first) - displayWidth(last)
      lines.push(`${first}${" ".repeat(Math.max(1, room))}${last}`.trimEnd())
    } else {
      lines.push(cells.join(" ".repeat(gap)).trimEnd())
    }
  }
  return lines
}

/** The lines of a border around `body`, `width` cells wide. */
function framed(body: string[], width: number): string[] {
  const inner = Math.max(0, width - 2)
  return [
    `╭${"─".repeat(inner)}╮`,
    ...body.map((line) => `│${pad(line, inner)}│`),
    `╰${"─".repeat(inner)}╯`,
  ]
}

/** A text's lines: cut at the width when it truncates, otherwise wrapped at blanks as the surface wraps it. */
function textLines(node: Laid, width: number): string[] {
  const text = inlineText(node)
  if (node.props.wrap === "truncate-end" && displayWidth(text) > width) {
    return [`${text.slice(0, Math.max(0, width - 1))}…`]
  }
  if (
    node.props.label !== undefined ||
    node.props.wrap !== undefined ||
    displayWidth(text) <= width
  ) {
    return [text]
  }
  const lines: string[] = []
  let line = ""
  for (const word of text.split(" ")) {
    let next = word
    if (line !== "") {
      next = `${line} ${word}`
    }
    if (displayWidth(next) > width && line !== "") {
      lines.push(line)
      line = word
    } else {
      line = next
    }
  }
  lines.push(line)
  return lines
}

/** A numeric prop, zero when absent. */
function numberProp(value: unknown): number {
  if (typeof value === "number") {
    return value
  }
  return 0
}

/** The cells a border takes of a box's width. */
function borderCells(bordered: boolean): number {
  if (bordered) {
    return 2
  }
  return 0
}

/** The lines of a box's children within `room` cells: stacked, side by side, or wrapped. */
function boxBody(box: Pick<Laid, "props" | "children">, room: number): string[] {
  const { props, children } = box
  if (props.flexDirection !== "row") {
    return nodesOf(children).flatMap((child) => layoutLines(child, room))
  }
  const gap = numberProp(props.columnGap)
  const blocks = nodesOf(children).map((child) => layoutLines(child, room))
  if (props.flexWrap === "wrap") {
    return wrapped(blocks, gap, room)
  }
  return beside(blocks, gap, props.justifyContent === "space-between", room)
}

/** The lines `node` draws within `width` cells. */
function layoutLines(node: unknown, width: number): string[] {
  if (typeof node === "function") {
    return layoutLines(node(), width)
  }
  if (Array.isArray(node)) {
    return node.flatMap((child) => layoutLines(child, width))
  }
  if (node === null || typeof node !== "object" || !("children" in node)) {
    if (typeof node === "string") {
      return [node]
    }
    return []
  }
  const { type, props, children } = node as Laid
  if (type !== "Box") {
    return textLines(node as Laid, width)
  }
  const bordered = props.borderStyle !== undefined
  const left = numberProp(props.paddingLeft)
  const right = numberProp(props.paddingRight)
  const room = width - left - right - borderCells(bordered)
  let body = boxBody({ props, children }, room)
  body = body.map((line) => " ".repeat(left) + line)
  if (right > 0) {
    body = body.map((line) => pad(line, left + room) + " ".repeat(right))
  }
  if (bordered) {
    body = framed(body, width)
  }
  if (props.marginTop === 1) {
    body.unshift("")
  }
  return body
}

/** The Now tab's pane drawn for `view` at `columns` cells, with buttons, as lines of text. */
function paneLines(view: NowView, columns: number): string[] {
  const now = paneNowOf(view)
  const plans = { total: 0, digest: "0", rows: [] }
  const tree = dashboardPaneTree(
    LAYOUT_ELEMENTS,
    { now, plans },
    { frame: 0, columns, action: () => undefined, openDetail: () => undefined },
  )
  return layoutLines(tree, columns)
}

/** The Now tab's pane drawn for `view` at `columns` cells on a surface that draws no buttons, as lines of text. */
function buttonlessLines(view: NowView, columns: number): string[] {
  const now = paneNowOf(view)
  const plans = { total: 0, digest: "0", rows: [] }
  return layoutLines(
    dashboardPaneTree(BUTTONLESS_ELEMENTS, { now, plans }, { frame: 0, columns }),
    columns,
  )
}

/** The widest line of `lines`, in cells. */
function widest(lines: readonly string[]): number {
  return Math.max(0, ...lines.map(displayWidth))
}

/** The pane's Now view and queue as the mod holds them, from a core view and an optional queue. */
function paneNowOf(
  view: NowView,
  queue: { head: PaneQueueHead; items: PaneQueueItem[] } = {
    head: { title: "", more: 0 },
    items: [],
  },
  agentOf: (plan: string, task: string) => string | undefined = () => undefined,
): PaneNow {
  const { head, fragments } = paneNowParts(view, queue, agentOf)
  const assembled = assemblePaneNow(head, fragments)
  if (assembled === undefined) {
    throw new Error("the fragments of a view did not assemble")
  }
  return assembled
}

/** The view the core builds from `data`, as of the fixtures' clock. */
function viewOf(data: NowViewInputs): NowView {
  return nowView(data, NOW)
}

export {
  BUTTONLESS_ELEMENTS,
  buttonlessLines,
  LAYOUT_ELEMENTS,
  layoutLines,
  paneLines,
  paneNowOf,
  viewOf,
  widest,
}

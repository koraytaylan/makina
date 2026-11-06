/** Mod interface harness: a recording element table, the text a drawn tree holds, and scripted dialog answers. */

import type {
  ModAskOptions,
  ModElement,
  ModElements,
  ModHookContext,
} from "../src/claude/modTypes.js"

/**
 * An element table whose constructors keep their children, so a test can read the text a tree draws:
 * each element is its type and the children the render function passed in its props.
 */
export const RECORDING_ELEMENTS = Object.fromEntries(
  (["Box", "Text"] as const).map((name) => [
    name,
    (props: Record<string, unknown> | null) =>
      ({ type: name, children: props?.children }) as ModElement,
  ]),
) as ModElements

/**
 * The recording element table plus the form elements: an `Input` or `Select` keeps its whole props, so a
 * test reads its key, value and options and calls its `onSubmit` or `onSelect` as the surface would.
 */
export const RECORDING_FORM_ELEMENTS = {
  ...RECORDING_ELEMENTS,
  ...Object.fromEntries(
    (["Input", "Select"] as const).map((name) => [
      name,
      (props: Record<string, unknown> | null) => ({ type: name, props }) as ModElement,
    ]),
  ),
} as ModElements

/** The recording element table plus a `Button`, which keeps its props as the form elements do. */
export const RECORDING_PRESSABLE_ELEMENTS = {
  ...RECORDING_ELEMENTS,
  ...Object.fromEntries(
    (["Button"] as const).map((name) => [
      name,
      (props: Record<string, unknown> | null) => ({ type: name, props }) as ModElement,
    ]),
  ),
} as ModElements

/**
 * The recording element table that keeps every element's props, so a test reads a card's colors,
 * border and layout with {@link drawnElements}.
 */
export const RECORDING_STYLED_ELEMENTS = Object.fromEntries(
  (["Box", "Text"] as const).map((name) => [
    name,
    (props: Record<string, unknown> | null) =>
      ({ type: name, props, children: props?.children }) as ModElement,
  ]),
) as ModElements

/** One element of a drawn tree with the props it was drawn with. */
export interface DrawnElement {
  readonly type: string
  readonly props: Record<string, unknown>
  readonly children: unknown
}

/** Every element a tree drawn with {@link RECORDING_STYLED_ELEMENTS} holds, in document order. */
export function drawnElements(node: unknown): DrawnElement[] {
  if (typeof node === "function") {
    return drawnElements(node())
  }
  if (Array.isArray(node)) {
    return node.flatMap(drawnElements)
  }
  if (node !== null && typeof node === "object" && "children" in node) {
    return [node as DrawnElement, ...drawnElements(node.children)]
  }
  return []
}

/** Every form element a drawn tree holds, in document order, as the props it was drawn with. */
export function drawnForms(node: unknown): Record<string, unknown>[] {
  if (typeof node === "function") {
    return drawnForms(node())
  }
  if (Array.isArray(node)) {
    return node.flatMap(drawnForms)
  }
  if (node === null || typeof node !== "object") {
    return []
  }
  if ("props" in node && node.props !== null && typeof node.props === "object") {
    return [node.props as Record<string, unknown>]
  }
  if ("children" in node) {
    return drawnForms(node.children)
  }
  return []
}

/** The props of the drawn form element with `key`; a missing one fails the test. */
export function drawnForm(node: unknown, key: string): Record<string, unknown> {
  const found = drawnForms(node).find((props) => props.key === key)
  if (found === undefined) {
    throw new Error(`no form element ${key} was drawn`)
  }
  return found
}

/**
 * Every string a drawn tree holds, in document order, through its nested children and arrays. The
 * render output reads its dynamic children through accessor functions, so an accessor is called.
 */
export function drawnText(node: unknown): string[] {
  if (typeof node === "string") {
    return [node]
  }
  if (typeof node === "function") {
    return drawnText(node())
  }
  if (Array.isArray(node)) {
    return node.flatMap(drawnText)
  }
  if (node !== null && typeof node === "object" && "children" in node) {
    return drawnText(node.children)
  }
  return []
}

/** An answer that dismisses its dialog step, which rejects as the platform does. */
export const DISMISSED: null = null

/** One dialog step the mod asked: its question, its option labels, and its header chip when it had one. */
export interface AskedStep {
  readonly question: string
  readonly options: readonly string[]
  readonly header?: string | undefined
}

/**
 * Answers the mod's dialog steps in order: a label or typed text, or DISMISSED to reject the step.
 * Returns the steps asked, so each test checks what the person was offered at every step.
 */
export function answerDialog(
  ctx: ModHookContext,
  answers: readonly (string | null)[],
): AskedStep[] {
  const asked: AskedStep[] = []
  const queue = [...answers]
  ctx.ui.ask = (question, options) => {
    if (Array.isArray(options)) {
      asked.push({ question, options })
    } else {
      const { header, options: labels } = options as ModAskOptions
      asked.push({ question, options: labels, header })
    }
    if (queue.length === 0) {
      return Promise.reject(new Error("unexpected dialog step"))
    }
    const answer = queue.shift()
    if (answer === DISMISSED) {
      return Promise.reject(new Error("dialog dismissed"))
    }
    return Promise.resolve(answer ?? "")
  }
  return asked
}

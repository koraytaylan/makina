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

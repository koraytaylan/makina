/**
 * Why a host opens its sidebar: one reason for each block that is at work or repairing, and one for
 * each block that needs a person. A host opens once for each reason it has not seen, so a block that
 * stays does not open the sidebar again, and a block that changes from work to needing a person does.
 */
import type { NowBlock } from "./nowViewTypes.ts"

/** The reason a block at work or repairing gives, after its id. */
const OPEN_FOR_WORK = "work"
/** The reason a block that needs a person gives, after its id. */
const OPEN_FOR_NEEDS = "needs"

/** Whether a block is at work now, rather than waiting for a chat, the watch or review. */
function isActiveWork(block: NowBlock): boolean {
  return block.state === "repairing" || (block.state === "working" && block.waits === undefined)
}

/** The reasons of `blocks`, in their order: none for blocks that only wait. */
function openReasons(blocks: readonly NowBlock[]): string[] {
  const reasons: string[] = []
  for (const block of blocks) {
    if (isActiveWork(block)) {
      reasons.push(`${block.id}|${OPEN_FOR_WORK}`)
    } else if (block.state === "needs you") {
      reasons.push(`${block.id}|${OPEN_FOR_NEEDS}`)
    }
  }
  return reasons
}

/** What a host remembers between two looks at the view: the reasons it saw at the last one. */
interface OpenMemory {
  readonly seen: readonly string[]
}

/** Whether a reason is a block that needs a person. */
function needsReason(reason: string): boolean {
  return reason.endsWith(`|${OPEN_FOR_NEEDS}`)
}

/**
 * Whether a host opens its sidebar at this look, and what it remembers for the next. A reason opens the
 * sidebar the first time it is seen, and a reason that left the view is forgotten, so work that starts
 * again opens it again; a reason that stays never opens it twice, so a sidebar the person closed stays
 * closed. At a host's first look (`memory` undefined) only work opens it: a block that needs a person
 * was left by an earlier session, and would open the sidebar at every start.
 */
function openDecision(
  memory: OpenMemory | undefined,
  opens: readonly string[],
): { readonly open: boolean; readonly memory: OpenMemory }
function openDecision(
  memory: OpenMemory | undefined,
  opens: readonly string[],
  options: { readonly incomplete?: boolean },
): { readonly open: boolean; readonly memory: OpenMemory | undefined }
function openDecision(
  memory: OpenMemory | undefined,
  opens: readonly string[],
  options?: { readonly incomplete?: boolean },
): { readonly open: boolean; readonly memory: OpenMemory | undefined } {
  if (options?.incomplete === true) {
    if (memory === undefined && opens.length === 0) {
      return { open: false, memory: undefined }
    }
    const seen = memory?.seen ?? []
    const merged = [...seen, ...opens.filter((reason) => !seen.includes(reason))]
    let open: boolean
    if (memory === undefined) {
      open = opens.some((reason) => !needsReason(reason))
    } else {
      open = opens.some((reason) => !seen.includes(reason))
    }
    return { open, memory: { seen: merged } }
  }
  const next: OpenMemory = { seen: [...opens] }
  if (memory === undefined) {
    return { open: opens.some((reason) => !needsReason(reason)), memory: next }
  }
  return { open: opens.some((reason) => !memory.seen.includes(reason)), memory: next }
}

export type { OpenMemory }
export { isActiveWork, OPEN_FOR_NEEDS, OPEN_FOR_WORK, openDecision, openReasons }

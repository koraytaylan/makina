/**
 * The open task detail tabs of the run panel: which tasks have a detail tab, which tab is active,
 * and how a press opens or closes one. The tabs keep only the task's plan and id; the detail reads
 * its entry and its log from the live view.
 */

import { createMemo, createSignal } from "solid-js"
import { OVERVIEW_TAB, type TaskDetailRef, taskDetailKey } from "./tuiSidebarLive.ts"

/** The detail tabs of one run panel and the tab that is active. */
interface DetailTabs {
  /** The open detail tabs, in the order they were opened. */
  readonly refs: () => readonly TaskDetailRef[]
  /** The tabs the strip draws: each detail's key and the task's id as its label. */
  readonly tabs: () => readonly { readonly key: string; readonly label: string }[]
  /** The active tab's key: the Now tab's {@link OVERVIEW_TAB}, or a detail's key. */
  readonly active: () => string
  readonly setActive: (key: string) => void
  /** The open detail the active tab shows, if the active tab is a detail. */
  readonly activeRef: () => TaskDetailRef | undefined
  /** Opens a task's detail tab, or focuses it when it is open already. */
  readonly open: (ref: TaskDetailRef) => void
  /** Closes a detail tab; closing the active one focuses the Now tab. */
  readonly close: (key: string) => void
  /** Closes all detail tabs and returns focus to the Now tab, used when switching sessions. */
  readonly reset: () => void
}

/** The detail tabs of a run panel, empty and focused on the Now tab. */
function useDetailTabs(): DetailTabs {
  const [refs, setRefs] = createSignal<readonly TaskDetailRef[]>([])
  const [active, setActive] = createSignal(OVERVIEW_TAB)
  const tabs = createMemo(() => refs().map((ref) => ({ key: taskDetailKey(ref), label: ref.task })))
  const activeRef = createMemo(() => refs().find((ref) => taskDetailKey(ref) === active()))
  const open = (ref: TaskDetailRef) => {
    const key = taskDetailKey(ref)
    if (!refs().some((candidate) => taskDetailKey(candidate) === key)) {
      setRefs([...refs(), ref])
    }
    setActive(key)
  }
  const close = (key: string) => {
    setRefs(refs().filter((ref) => taskDetailKey(ref) !== key))
    if (active() === key) {
      setActive(OVERVIEW_TAB)
    }
  }
  const reset = () => {
    setRefs([])
    setActive(OVERVIEW_TAB)
  }
  return {
    refs,
    tabs,
    active,
    setActive,
    activeRef,
    open,
    close,
    reset,
  }
}

export type { DetailTabs }
export { useDetailTabs }

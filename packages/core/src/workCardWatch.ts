/**
 * Tell a view in another process that a card of a checkout changed, as `onWorkChange` tells one in
 * this process. It only hurries a view that also polls, so every failure is logged and left to the
 * next poll.
 */
import { type FSWatcher, watch } from "node:fs"
import { mkdir } from "node:fs/promises"
import { PRIVATE_DIRECTORY_MODE } from "./fsPath.ts"
import { journalFailure } from "./journal.ts"
import { workCardDirectory } from "./workCards.ts"

/** How long changes are gathered before the view is told once. */
const WORK_CARD_SETTLE_MS = 150

/** A watch of one checkout's cards at a time: `follow` moves it, `stop` ends it for good. */
interface WorkCardFollower {
  follow: (root: string) => Promise<void>
  stop: () => void
}

/** Call `changed` shortly after a card of the checkout last followed is written or removed. */
function followWorkCards(changed: () => void): WorkCardFollower {
  let followed: string | undefined
  let watcher: FSWatcher | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  const close = (): void => {
    watcher?.close()
    watcher = undefined
    clearTimeout(timer)
    timer = undefined
  }
  const tell = (): void => {
    timer ??= setTimeout(() => {
      timer = undefined
      changed()
    }, WORK_CARD_SETTLE_MS)
  }
  return {
    follow: async (root) => {
      if (stopped || root === followed) {
        return
      }
      followed = root
      close()
      try {
        const directory = await workCardDirectory(root)
        // The first card of a repository must be seen too, so its directory exists before the watch.
        await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
        if (stopped || followed !== root) {
          return
        }
        watcher = watch(directory, { persistent: false }, tell)
        watcher.on("error", (error) => {
          journalFailure("work card watch", error)
          close()
        })
      } catch (error) {
        journalFailure("work card watch", error)
      }
    },
    stop: () => {
      stopped = true
      close()
    },
  }
}

export type { WorkCardFollower }
export { followWorkCards }

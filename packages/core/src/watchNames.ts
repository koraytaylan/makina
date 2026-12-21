/** What a watch, and the run of one tracker item, are called at the start of their notices. */

/** The watch's name at the start of its notices. */
const WATCH_NAME = "Makina watch"

/** An item key that is an issue number. */
const NUMBER_KEY = /^\d+$/u

/** The name a run scoped to one tracker item begins its notices with: `Makina implementation of #335`, or of its key. */
function itemRunName(key: string): string {
  if (NUMBER_KEY.test(key)) {
    return `Makina implementation of #${key}`
  }
  return `Makina implementation of ${key}`
}

/** What a watch is called in its notices and status: the watch, or the item it is scoped to. */
function runName(item: string | undefined): string {
  if (item === undefined) {
    return WATCH_NAME
  }
  return itemRunName(item)
}

export { itemRunName, runName, WATCH_NAME }

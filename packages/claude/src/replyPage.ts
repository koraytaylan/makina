/**
 * The page arithmetic the dashboard pane's paged replies share: how many whole items, from a start,
 * one reply's encoding holds within its character bound.
 */

/** The JSON text that separates two items of a page. */
const ITEM_SEPARATOR_CHARACTERS = ",".length

/**
 * Where the page from `start` ends: as many whole `items` as fit `limit` characters beside `frame`,
 * the page's encoding with no item. The first item always counts, so paging always advances: the
 * caller bounds an item far under `limit`.
 */
function replyPageEnd(
  frame: string,
  items: readonly unknown[],
  start: number,
  limit: number,
): number {
  if (start >= items.length) {
    return start
  }
  let end = start + 1
  let length = frame.length + JSON.stringify(items[start]).length
  while (end < items.length) {
    const next = length + ITEM_SEPARATOR_CHARACTERS + JSON.stringify(items[end]).length
    if (next > limit) {
      break
    }
    length = next
    end += 1
  }
  return end
}

export { replyPageEnd }

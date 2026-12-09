/** The bounds of the Now view: how many of each it holds and how long a line of text it keeps. */
/** The most rows one section holds; the rest are counted in its `more`. */
const MAX_NOW_ROWS = 12
/** The most blocks the view holds; the rest are counted in `moreBlocks`. */
const MAX_NOW_BLOCKS = 8
/** The most agent rows one card holds; the rest are counted in its `moreAgents`. */
const MAX_NOW_AGENTS = 16
/** The most log lines a card holds. */
const MAX_NOW_LOG_LINES = 2
/** The most failure lines the view holds. */
const MAX_NOW_FAILURES = 6
/** The most blocks that need the person that stay blocks; older ones become rows of a list. */
const MAX_NEEDS_BLOCKS = 2
/** The most items the `next` list names. */
const MAX_NEXT_ITEMS = 3

/** The longest address the view keeps whole; a longer one is not shown, since a cut one opens another page. */
const MAX_NOW_URL_CHARACTERS = 300

/** The characters of a title, a label or a note, and of a cause, and of a failure line. */
const NOW_TITLE_CHARACTERS = 100
/** The characters of a note. */
const NOW_NOTE_CHARACTERS = 120
/** The characters of a block's sentence that quotes a cause. */
const NOW_SENTENCE_CAUSE_CHARACTERS = 60
/** The characters of a cause. */
const NOW_CAUSE_CHARACTERS = 400
/** The characters of a failure line. */
const NOW_FAILURE_CHARACTERS = 200

export {
  MAX_NEEDS_BLOCKS,
  MAX_NEXT_ITEMS,
  MAX_NOW_AGENTS,
  MAX_NOW_BLOCKS,
  MAX_NOW_FAILURES,
  MAX_NOW_LOG_LINES,
  MAX_NOW_ROWS,
  MAX_NOW_URL_CHARACTERS,
  NOW_CAUSE_CHARACTERS,
  NOW_FAILURE_CHARACTERS,
  NOW_NOTE_CHARACTERS,
  NOW_SENTENCE_CAUSE_CHARACTERS,
  NOW_TITLE_CHARACTERS,
}

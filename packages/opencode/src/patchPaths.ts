/** The paths a call of OpenCode's `patch` tool names, read from its text before any of them is judged or written. */
import { refusalOf } from "@makina/core/errorMessage.ts"
import { excerpt } from "@makina/core/excerpt.ts"
import { isPlainRecord } from "@makina/core/record.ts"

/** The `patch` lines that name a file: the three file headers and an update's move target. */
const PATCH_PATH_MARKERS = [
  "*** Add File: ",
  "*** Update File: ",
  "*** Delete File: ",
  "*** Move to: ",
] as const

/** The `patch` lines that name no file: the patch's bounds, an update's end-of-file mark and the environment line. */
const PATCH_PLAIN_MARKERS = [
  "*** Begin Patch",
  "*** End Patch",
  "*** End of File",
  "*** Environment ID:",
] as const

/** What a marker line of a patch starts with; a line of a file's own text follows a `+`, a `-` or a space. */
const PATCH_MARKER_PREFIX = "*** "

/** The most of an unknown patch line a refusal quotes. */
const MAX_QUOTED_PATCH_LINE = 200

/**
 * Every path a `patch` call names, as OpenCode's parser takes it: the trimmed rest of each line that, trimmed,
 * starts with a file header or the move marker, wherever in the text it stands. The scan takes more lines for
 * headers than the parser does and never fewer, so no path the tool writes goes unjudged.
 * @throws {Error} A refusal when the call holds no patch text, or a line starts as a marker the scan does not
 * know, which may name a path it cannot read.
 */
function patchPaths(input: unknown): string[] {
  if (!(isPlainRecord(input) && typeof input.patchText === "string")) {
    throw new Error(
      refusalOf("a patch without its text names no path to judge, so nothing of it is applied"),
    )
  }
  return input.patchText.split("\n").flatMap((line) => {
    const header = line.trim()
    const marker = PATCH_PATH_MARKERS.find((candidate) => header.startsWith(candidate))
    if (marker !== undefined) {
      return [header.slice(marker.length).trim()]
    }
    if (
      line.startsWith(PATCH_MARKER_PREFIX) &&
      !PATCH_PLAIN_MARKERS.some((plain) => header.startsWith(plain))
    ) {
      throw new Error(
        refusalOf(
          `the patch line "${excerpt(header, MAX_QUOTED_PATCH_LINE)}" is no marker this host knows, so the paths it may name cannot be judged and nothing of the patch is applied`,
        ),
      )
    }
    return []
  })
}

export { patchPaths }

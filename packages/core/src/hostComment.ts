/**
 * The hidden mark every comment makina posts on a forge or tracker ends with,
 * so feedback never reads makina's own comments as a reviewer's.
 */
export const HOST_COMMENT_MARK = "<!-- makina -->"

/** The text followed by a blank line and the mark. */
export const markedComment = (text: string): string => `${text}\n\n${HOST_COMMENT_MARK}`

/** Whether a comment body is one makina posted: it ends with the mark, trailing whitespace aside. */
export const isHostComment = (body: string): boolean => body.trimEnd().endsWith(HOST_COMMENT_MARK)

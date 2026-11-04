/** Bounds the role hook's static Bash screen judges a command against; each refusal names the bound it reached. */
/** The most distinct words one command may name before the screen refuses it unjudged. */
export const MAX_JUDGED_WORDS = 2048
/** The most paths one glob word may expand to on disk, over every directory it walks, before the screen refuses it. */
export const MAX_GLOB_EXPANSIONS = 4096
/** The most paths a command may resolve to, over its words and bases, before the screen refuses it unjudged. */
export const MAX_JUDGED_CANDIDATES = 4096
/** The most directories the bases a command's relative words resolve against may hold. */
export const MAX_JUDGED_BASES = 32
/** The characters of a named word a refusal quotes, so a long argument cannot flood the reason. */
export const MAX_NAMED_WORD_CHARACTERS = 200

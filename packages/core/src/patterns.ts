import {
  APPROVE_COMMAND_NAME,
  IMPLEMENT_COMMAND_NAME,
  INIT_COMMAND_TEXT,
  PLAN_COMMAND_NAME,
  REPAIR_COMMAND_NAME,
  RETRY_TASK_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
  WATCH_COMMAND_TEXT,
} from "./commandText.ts"

/** Digits in a plan number; every plan directory and plan title shares this width. */
const PLAN_NUMBER_WIDTH = 4
/**
 * Digits in a packet filename's `WWSS` prefix: the two-digit workstream then the
 * two-digit sequence, a different quantity from the plan number.
 */
const PACKET_PREFIX_WIDTH = 4
// The shared slug word grammar: lowercase letters and digits in words joined by single hyphens.
const SLUG_WORDS = "[a-z0-9]+(?:-[a-z0-9]+)*"
// The `NNNN-slug` plan directory name: the plan number then the slug word grammar.
/** One slug on its own: lowercase words joined by single hyphens, safe as a file name. */
const slugPattern = new RegExp(`^${SLUG_WORDS}$`, "u")
const planDirectoryPattern = new RegExp(`^\\d{${PLAN_NUMBER_WIDTH}}-${SLUG_WORDS}$`, "u")
// The strict authoring `WWSS-task-id.md` packet filename: the id uses the plan directory's word grammar.
const packetFilenamePattern = new RegExp(
  `^(\\d{${PACKET_PREFIX_WIDTH}})-(?<id>${SLUG_WORDS})\\.md$`,
  "u",
)
/**
 * The lenient structural `WWSS-task-id.md` packet filename contract, whose named
 * `id` group is the task id. Authoring additionally requires
 * `packetFilenamePattern`, while loading and repair keep this looser `[a-z0-9-]+`
 * grammar so older saved plans stay readable and repairable.
 */
const legacyPacketFilenamePattern = new RegExp(
  `^(\\d{${PACKET_PREFIX_WIDTH}})-(?<id>[a-z0-9-]+)\\.md$`,
  "u",
)
// An all-numeric slug-shaped word such as the date `2026-10-20`; free text never binds it as a plan.
const numericSlugWordPattern = /^\d{4}(?:-\d+)+$/u
const decimalArgumentPattern = /^\d+$/u
// Leading zeros of a decimal numeral, keeping at least one digit.
const leadingZerosPattern = /^0+(?=\d)/u
const modelReferencePattern =
  /^[a-z0-9._~:@-]+\/[a-z0-9._~:@-]+(?:\/[a-z0-9._~:@-]+)*(?:#[a-z0-9._~:@-]+)?$/iu
const tomlTableHeaderPattern = /^\s*\[/u
// The one shared frontmatter delimiter contract: the block closes only at a line that is exactly `---`.
// An immediately closed block (`---` then `---`) is its own alternative, leaving the group unset, so a
// later Markdown horizontal rule can never be mistaken for the closing delimiter of an empty block.
const frontmatterHeaderPattern = /^---\r?\n(?:---|(?<frontmatter>[\s\S]*?)\r?\n---)(?:\r?\n|$)/u
const markdownExtensionPattern = /\.md$/u
// The case-insensitive Markdown candidate contract plan loading and the dashboard share: a
// mis-cased `.MD` packet reaches the filename contract and fails loudly, never silently dropped.
const markdownFileCandidatePattern = /\.md$/iu
// One line break, LF or CRLF.
const lineBreakPattern = /\r?\n/u
const planTitlePattern = new RegExp(
  `^# Plan \\d{${PLAN_NUMBER_WIDTH}} — (?<title>.*?)(?: — [^\\n]*)?$`,
  "mu",
)
const trailingPeriodPattern = /\.$/u
const workstreamNumberPattern = /^\d{4}$/u
// Every command prefix ends at whitespace or end of input, so a bare command yields an empty argument.
const implementCommandPrefixPattern = new RegExp(`^\\/?${IMPLEMENT_COMMAND_NAME}(?:\\s+|$)`, "iu")
const planCommandPrefixPattern = new RegExp(`^\\/?${PLAN_COMMAND_NAME}(?:\\s+|$)`, "iu")
const approveCommandPrefixPattern = new RegExp(`^\\/?${APPROVE_COMMAND_NAME}(?:\\s+|$)`, "iu")
const repairCommandPrefixPattern = new RegExp(`^\\/?${REPAIR_COMMAND_NAME}(?:\\s+|$)`, "iu")
const retryTaskCommandPrefixPattern = new RegExp(`^\\/?${RETRY_TASK_COMMAND_NAME}(?:\\s+|$)`, "iu")
const stopPlanCommandPrefixPattern = new RegExp(
  `^\\/?${STOP_PLAN_COMMAND_TEXT.name}(?:\\s+|$)`,
  "iu",
)
const initCommandPrefixPattern = new RegExp(`^\\/?${INIT_COMMAND_TEXT.name}(?:\\s+|$)`, "iu")
const watchCommandPrefixPattern = new RegExp(`^\\/?${WATCH_COMMAND_TEXT.name}(?:\\s+|$)`, "iu")
// The legacy plan-level STATUS.md `- **Status:** <value>` bullet.
const planStatusBulletPattern = /^- \*\*Status:\*\*\s*(?<status>.+)$/mu
// A plan STATUS.md heading's trailing status, such as `# Plan 0012 — Title — 🔄 In progress`.
const statusHeadingPattern = /^(?<title># .+ — )\p{Extended_Pictographic}.*$/mu
const statusProgressBulletPattern = /^- \*\*Progress:\*\*.*$/mu
const statusIntegrationBulletPattern = /^- \*\*Integration:\*\*.*$/mu
const timestampMillisecondsPattern = /\.\d+Z$/u
// A roll-up row's status-doc link, `[status](<slug>/STATUS.md)`, naming the plan the row belongs to.
const rollupStatusLinkPattern = /\]\((?:\.\/)?(?<slug>[^()\s/]+)\/STATUS\.md\)/u
const completeStatusPattern = /^(?:✅\s*)?(?:complete|completed|done)$/iu
const failedStatusPattern = /fail/iu
const trailingNewlinesPattern = /\n*$/u
// Every trailing line break, LF or CRLF, so a CRLF document's tail is stripped whole.
const trailingLineBreaksPattern = /(?:\r?\n)*$/u
// One GFM table delimiter cell such as `---`, `:--` or `:-:`.
const tableDelimiterCellPattern = /^:?-+:?$/u
// A GFM table cell separator: a pipe not escaped, so it follows an even number (possibly zero) of backslashes.
const tableCellSeparatorPattern = /(?<=(?:^|[^\\])(?:\\\\)*)\|/u
// The host-owned STATUS.md run log heading, anchored to a whole line rather than any mention of it.
// The line's CR stays out of the match, so the section body begins with the complete CRLF break.
const factoryRunsHeadingPattern = /^## Factory runs[ \t]*(?=\r?$)/mu
// A level-one or level-two Markdown heading closes the section above it; deeper headings nest inside.
const sectionHeadingPattern = /^#{1,2}[ \t]/mu

/**
 * The argument a slash command carries: the trimmed prompt text with the
 * command's prefix removed and the remainder trimmed. A missing prompt and a
 * bare command both yield the empty string; text that does not start with the
 * command is returned trimmed but otherwise unchanged.
 */
function commandArgument(text: string | undefined, prefix: RegExp): string {
  return (text ?? "").trim().replace(prefix, "").trim()
}

export {
  approveCommandPrefixPattern,
  commandArgument,
  completeStatusPattern,
  decimalArgumentPattern,
  factoryRunsHeadingPattern,
  failedStatusPattern,
  frontmatterHeaderPattern,
  implementCommandPrefixPattern,
  initCommandPrefixPattern,
  leadingZerosPattern,
  legacyPacketFilenamePattern,
  lineBreakPattern,
  markdownExtensionPattern,
  markdownFileCandidatePattern,
  modelReferencePattern,
  numericSlugWordPattern,
  PLAN_NUMBER_WIDTH,
  packetFilenamePattern,
  planCommandPrefixPattern,
  planDirectoryPattern,
  planStatusBulletPattern,
  planTitlePattern,
  repairCommandPrefixPattern,
  retryTaskCommandPrefixPattern,
  rollupStatusLinkPattern,
  sectionHeadingPattern,
  slugPattern,
  statusHeadingPattern,
  statusIntegrationBulletPattern,
  statusProgressBulletPattern,
  stopPlanCommandPrefixPattern,
  tableCellSeparatorPattern,
  tableDelimiterCellPattern,
  timestampMillisecondsPattern,
  tomlTableHeaderPattern,
  trailingLineBreaksPattern,
  trailingNewlinesPattern,
  trailingPeriodPattern,
  watchCommandPrefixPattern,
  workstreamNumberPattern,
}

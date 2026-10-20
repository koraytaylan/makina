const planDirectoryPattern = /^\d{4}-[a-z0-9]+(?:-[a-z0-9]+)*$/u
const decimalArgumentPattern = /^\d+$/u
const modelReferencePattern =
  /^[a-z0-9._~:@-]+\/[a-z0-9._~:@-]+(?:\/[a-z0-9._~:@-]+)*(?:#[a-z0-9._~:@-]+)?$/iu
const tomlTableHeaderPattern = /^\s*\[/u
// The one shared frontmatter delimiter contract: the block closes only at a line that is exactly `---`.
const frontmatterHeaderPattern = /^---\r?\n(?<frontmatter>[\s\S]*?)\r?\n---(?:\r?\n|$)/u
const markdownExtensionPattern = /\.md$/u
const planTitlePattern = /^# Plan \d{4} — (?<title>.*?)(?: — [^\n]*)?$/mu
const trailingPeriodPattern = /\.$/u
const workstreamNumberPattern = /^\d{4}$/u
const gitConflictLinePattern = /^(?:UU|AA|DD|AU|UA|DU|UD)/u
// Every command prefix ends at whitespace or end of input, so a bare command yields an empty argument.
const commandPrefixPattern = /^\/?makina-implement(?:\s+|$)/iu
const authorCommandPrefixPattern = /^\/?makina-plan(?:\s+|$)/iu
const approveCommandPrefixPattern = /^\/?makina-plan-approve(?:\s+|$)/iu
const repairCommandPrefixPattern = /^\/?makina-repair(?:\s+|$)/iu
const stopPlanCommandPrefixPattern = /^\/?makina-stop-plan(?:\s+|$)/iu
const taskStatusBulletPattern = /^- \*\*Status:\*\*\s*(?<status>.+)$/mu
const timestampMillisecondsPattern = /\.\d+Z$/u
const completeStatusPattern = /^(?:✅\s*)?(?:complete|completed|done)$/iu
const failedStatusPattern = /fail/iu
const trailingNewlinesPattern = /\n*$/u

export {
  approveCommandPrefixPattern,
  authorCommandPrefixPattern,
  commandPrefixPattern,
  completeStatusPattern,
  decimalArgumentPattern,
  failedStatusPattern,
  frontmatterHeaderPattern,
  gitConflictLinePattern,
  markdownExtensionPattern,
  modelReferencePattern,
  planDirectoryPattern,
  planTitlePattern,
  repairCommandPrefixPattern,
  stopPlanCommandPrefixPattern,
  taskStatusBulletPattern,
  timestampMillisecondsPattern,
  tomlTableHeaderPattern,
  trailingNewlinesPattern,
  trailingPeriodPattern,
  workstreamNumberPattern,
}

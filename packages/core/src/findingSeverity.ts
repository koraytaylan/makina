/** How two reports of one defect class rank together. */
import { DEFAULT_FINDING_SEVERITY, SEVERITIES, type Severity } from "./types.ts"

/**
 * The more severe of two reports' severities, so a defect class reported twice is never ranked below
 * either report. A report with no severity blocks as {@link DEFAULT_FINDING_SEVERITY}.
 */
function higherSeverity(first: Severity | undefined, second: Severity | undefined): Severity {
  const one = first ?? DEFAULT_FINDING_SEVERITY
  const other = second ?? DEFAULT_FINDING_SEVERITY
  if (SEVERITIES.indexOf(other) < SEVERITIES.indexOf(one)) {
    return other
  }
  return one
}

export { higherSeverity }

import { readdir } from "node:fs/promises"
import { basename } from "node:path"
import { PLANNING_BRANCH_PREFIX } from "./checkpoint.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { plainFailureCause, shownCause } from "./errorMessage.ts"
import { isMissingFileError } from "./fsPath.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { PLANNING_RECORD_EXTENSION } from "./planningRecordRead.ts"

/** Entry identity and labels for a directory whose listing failed for a reason other than absence. */
interface UnreadableDirectory {
  slug: string
  title: string
  status: string
  label: string
}

const UNREADABLE_PLANNING_DIRECTORY: UnreadableDirectory = {
  slug: `${PLANNING_BRANCH_PREFIX}planning-records`,
  title: "Planning records unreadable",
  status: "Unreadable planning records",
  label: "planning records",
}
const UNREADABLE_PUBLISHED_PLANS: UnreadableDirectory = {
  slug: "published-plans",
  title: "Published plans unreadable",
  status: "Unreadable plans directory",
  label: "published plans",
}
const UNREADABLE_LEGACY_DRAFTS: UnreadableDirectory = {
  slug: "legacy-drafts",
  title: "Legacy drafts unreadable",
  status: "Unreadable drafts directory",
  label: "legacy drafts",
}

/** One unreadable planning record, kept visible instead of blanking the dashboard. */
interface InvalidPlanningRecord {
  file: string
  cause: string
}

/**
 * A visible, never-runnable stand-in for unreadable host records. It stays
 * `staged` so every run path refuses it, and `invalidRecord` keeps it from
 * being presented as a legacy draft or pending proposal.
 */
function invalidRecordPlan(entry: {
  slug: string
  title: string
  status: string
  reason: string
}): DashboardPlan {
  return {
    slug: entry.slug,
    title: entry.title,
    status: entry.status,
    progress: "—",
    outcome: "—",
    scope: "",
    tasks: [],
    files: [],
    staged: true,
    invalidRecord: true,
    checkpointError: entry.reason,
    execution: "failed",
  }
}

function invalidPlanningRecordPlan({ file, cause }: InvalidPlanningRecord): DashboardPlan {
  return invalidRecordPlan({
    slug: `${PLANNING_BRANCH_PREFIX}${basename(file, PLANNING_RECORD_EXTENSION)}`,
    title: `Invalid planning record ${file}`,
    status: "Invalid planning record",
    reason: `invalid planning record: ${file}: ${cause}`,
  })
}

function unreadableDirectoryPlan(directory: UnreadableDirectory, error: unknown): DashboardPlan {
  return invalidRecordPlan({
    slug: directory.slug,
    title: directory.title,
    status: directory.status,
    reason: `${directory.label} unreadable: ${plainFailureCause(error)}`,
  })
}

/**
 * Only a missing directory reads as empty. The dashboard shows a listing
 * failure as an entry beside the readable sources. A required listing fails
 * with its cause so a scheduler cannot take a failed read for an empty list.
 */
async function listPlanDirectories(
  dir: string,
  unreadable: UnreadableDirectory,
  required = false,
): Promise<{ slugs: string[]; invalid: DashboardPlan[] }> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return {
      slugs: entries
        .filter((entry) => entry.isDirectory() && planDirectoryPattern.test(entry.name))
        .map((entry) => entry.name),
      invalid: [],
    }
  } catch (error) {
    if (isMissingFileError(error)) {
      return { slugs: [], invalid: [] }
    }
    if (required) {
      throw new Error(`${unreadable.label} unreadable: ${shownCause(error)}`, { cause: error })
    }
    return { slugs: [], invalid: [unreadableDirectoryPlan(unreadable, error)] }
  }
}

export {
  invalidPlanningRecordPlan,
  listPlanDirectories,
  UNREADABLE_LEGACY_DRAFTS,
  UNREADABLE_PLANNING_DIRECTORY,
  UNREADABLE_PUBLISHED_PLANS,
  unreadableDirectoryPlan,
}

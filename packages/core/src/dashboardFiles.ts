import type { Dirent } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import type { DashboardFile } from "./dashboardTypes.ts"
import { plainFailureCause } from "./errorMessage.ts"
import { isMissingFileError } from "./fsPath.ts"
import { markdownFileCandidatePattern } from "./patterns.ts"
import { planDocOrder } from "./planPaths.ts"

/**
 * The kind of a plan read failure, named in plain words. The raw message is
 * never shown: it carries the errno code and an absolute path.
 */
type PlanReadFailure = "permission" | "missing" | "other"

/** The plain-words sentence for each kind of plan read failure. */
const PLAN_READ_FAILURE_TEXT: Readonly<Record<PlanReadFailure, string>> = {
  permission: "could not read the plan files (permission denied)",
  missing: "a plan file is missing",
  other: "could not read the plan files",
}

/** The kind of a plan read failure, from its errno code. */
function planReadFailureOf(error: unknown): PlanReadFailure {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code
  if (code === "EACCES" || code === "EPERM") {
    return "permission"
  }
  if (code === "ENOENT") {
    return "missing"
  }
  return "other"
}

async function readDocument(path: string): Promise<
  | {
      content: string
      unreadable?: { cause: string; failure: PlanReadFailure }
    }
  | undefined
> {
  try {
    return { content: await readFile(path, "utf8") }
  } catch (error) {
    if (isMissingFileError(error)) {
      return undefined
    }
    return {
      content: "",
      unreadable: { cause: plainFailureCause(error), failure: planReadFailureOf(error) },
    }
  }
}

/**
 * The plan-level summary of read failures in plain words, or undefined when
 * everything was read. The most specific cause present is named: permission
 * first, then any other read failure, then a missing file.
 */
function planReadError(failures: ReadonlySet<PlanReadFailure>): string | undefined {
  for (const failure of ["permission", "other", "missing"] as const) {
    if (failures.has(failure)) {
      return PLAN_READ_FAILURE_TEXT[failure]
    }
  }
  return undefined
}

/**
 * Every markdown document under a plan directory, in review order. Each
 * directory and file fails in isolation: absence (a plan removed between
 * listing and reading) is silent, while any other failure keeps the readable
 * documents, marks an unreadable file instead of showing it as empty, and is
 * named in `readError`. A `subdirectory` limits the read to its direct documents.
 */
async function readPlanFiles(
  dir: string,
  subdirectory = "",
): Promise<{ files: DashboardFile[]; readError?: string }> {
  const failures = new Set<PlanReadFailure>()
  const paths: string[] = []
  const walk = async (absolute: string, prefix: string): Promise<void> => {
    let entries: Dirent[]
    try {
      entries = await readdir(absolute, { withFileTypes: true })
    } catch (error) {
      if (!isMissingFileError(error)) {
        failures.add(planReadFailureOf(error))
      }
      return
    }
    await Promise.all(
      entries.map(async (entry) => {
        let path: string
        if (prefix) {
          path = `${prefix}/${entry.name}`
        } else {
          path = entry.name
        }
        if (entry.isDirectory() && subdirectory === "") {
          await walk(join(absolute, entry.name), path)
        } else if (entry.isFile() && markdownFileCandidatePattern.test(entry.name)) {
          paths.push(path)
        }
      }),
    )
  }
  await walk(join(dir, subdirectory), subdirectory)
  const files = await Promise.all(
    planDocOrder(paths).map(async (path): Promise<DashboardFile[]> => {
      const read = await readDocument(join(dir, path))
      if (read === undefined) {
        return []
      }
      if (read.unreadable === undefined) {
        return [{ path, content: read.content }]
      }
      failures.add(read.unreadable.failure)
      return [{ path, content: "", unreadable: read.unreadable.cause }]
    }),
  )
  const readError = planReadError(failures)
  return { files: files.flat(), ...(readError && { readError }) }
}

export { readPlanFiles }

/** Carries a run's in-run amendment into the published plan record when a repair left its files alone. */
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { gitOk, LITERAL_PATHSPECS, WITHOUT_HOOKS } from "./git.ts"
import { revParse } from "./gitRepository.ts"
import { showIfPresent } from "./gitTree.ts"
import { repairedPlanDocument } from "./planRecordRepair.ts"
import { mapSequentially } from "./sequential.ts"

/** Paths a carrying commit's subject names; a commit of more counts the rest. */
const MAX_NAMED_CARRIED_PATHS = 3

/**
 * Commit, on the base branch checked out in `root`, the amended text of each record file in
 * `paths` that a repair left as the saved base had it, so the repaired published record can
 * supersede the run's in-run amendment `approved` without reverting it. Each file takes the
 * amendment's requirements and keeps the published record's own status fields and run notes, as a
 * repair copying it by hand would. Only these paths are committed; nothing else in the checkout is
 * staged.
 * @returns The new head, or undefined, with nothing written, when the amendment deleted one of
 *   the files: the host carries a requirement, never a deletion.
 */
async function carryUntouchedAmendment(
  root: string,
  planDir: string,
  approved: string,
  paths: readonly string[],
): Promise<string | undefined> {
  const carried = await mapSequentially(paths, async (path) => {
    const amended = await showIfPresent(root, approved, path)
    if (amended === undefined) {
      return
    }
    const published = await showIfPresent(root, "HEAD", path)
    return { path, text: repairedPlanDocument(path, amended, published, planDir) }
  })
  const documents = carried.filter((document) => document !== undefined)
  if (documents.length < paths.length) {
    return undefined
  }
  await mapSequentially(documents, async ({ path, text }) => {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), text)
  })
  await gitOk(root, [LITERAL_PATHSPECS, "add", "--", ...paths])
  await gitOk(root, [
    ...WITHOUT_HOOKS,
    LITERAL_PATHSPECS,
    "commit",
    "--only",
    "-m",
    carryMessage(planDir, paths),
    "--",
    ...paths,
  ])
  return revParse(root, "HEAD")
}

/** The carrying commit's subject: the plan and the record files carried, named up to the cap. */
function carryMessage(planDir: string, paths: readonly string[]): string {
  const names = paths
    .slice(0, MAX_NAMED_CARRIED_PATHS)
    .map((path) => path.slice(planDir.length + 1))
  let more = ""
  if (paths.length > names.length) {
    more = ` and ${paths.length - names.length} more`
  }
  return `docs(plan): carry the in-run amendment of ${names.join(", ")}${more} into the published record`
}

export { carryUntouchedAmendment }

/** Carries a run's in-run amendment into the published plan record when a repair left its files alone. */
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { gitOk, LITERAL_PATHSPECS, WITHOUT_HOOKS } from "./git.ts"
import { revParse } from "./gitRepository.ts"
import { showIfPresent } from "./gitTree.ts"
import { planAuthorizationRelPath } from "./planPaths.ts"
import { planRecordChanges } from "./planRecord.ts"
import { repairedPlanDocument } from "./planRecordRepair.ts"
import { commitVanished } from "./recoverRewritten.ts"
import { mapSequentially } from "./sequential.ts"
import { documentLineEnding } from "./status.ts"

/** Paths a carrying commit's subject names; a commit of more counts the rest. */
const MAX_NAMED_CARRIED_PATHS = 3

/** An authorization record entry starts at a second- or third-level heading and runs to the next. */
const AUTHORIZATION_ENTRY_HEADING = /^#{2,3} /u

/** The entries of an authorization record, each trimmed; text before the first heading is none. */
function authorizationEntries(text: string): string[] {
  const entries: string[][] = []
  for (const line of text.split("\n")) {
    if (AUTHORIZATION_ENTRY_HEADING.test(line)) {
      entries.push([line])
    } else {
      entries.at(-1)?.push(line)
    }
  }
  return entries.map((lines) => lines.join("\n").trim())
}

/**
 * The published authorization record with every entry the run's in-run amendments recorded and
 * the repaired record lacks appended in their order, or undefined when it lacks none. A repair that
 * rewrote the record keeps its own text; the host only adds the entries it dropped, so an amended
 * requirement the host carries never stands in the published record without its recorded basis.
 * @param texts The record at the run's saved base, at the amendment and as published.
 */
function withAmendmentEntries(texts: {
  saved: string
  amended: string
  published: string
}): string | undefined {
  const before = new Set(authorizationEntries(texts.saved))
  const kept = new Set(authorizationEntries(texts.published))
  const missing = authorizationEntries(texts.amended).filter(
    (entry) => !(before.has(entry) || kept.has(entry)),
  )
  if (missing.length === 0) {
    return undefined
  }
  const eol = documentLineEnding(texts.published)
  const separator = `${eol}${eol}`
  return `${[texts.published.trimEnd(), ...missing].join(separator)}${eol}`
}

/**
 * The authorization record a carrying commit must write when a repair changed that record without
 * the entries of the run's in-run amendment `approved`: its path and repaired text, or undefined
 * when the repair left the record alone (it is then carried whole), the record is absent on either
 * side, or no entry is missing.
 */
async function droppedAuthorizationEntries(
  root: string,
  planDir: string,
  revisions: { saved: string; approved: string },
): Promise<{ path: string; text: string } | undefined> {
  const path = planAuthorizationRelPath(planDir)
  const [saved, amended, published] = await Promise.all([
    showIfPresent(root, revisions.saved, path),
    showIfPresent(root, revisions.approved, path),
    showIfPresent(root, "HEAD", path),
  ])
  if (amended === undefined || published === undefined || published === (saved ?? "")) {
    return undefined
  }
  const text = withAmendmentEntries({ saved: saved ?? "", amended, published })
  if (text === undefined) {
    return undefined
  }
  return { path, text }
}

/**
 * What a repair's published record lacks of the run's in-run amendment `approved`: the record
 * paths the amendment changed from the saved base that the repaired record still holds as the
 * saved base did, and the amendment's authorization entries a repair's rewrite of that record
 * dropped. Both are empty when the saved base was deleted by a history rewrite, which
 * re-anchoring has already handled.
 */
async function amendmentToCarry(
  root: string,
  planDir: string,
  approved: string,
  bases: { saved: string; current: string },
): Promise<CarriedRecord> {
  if (await commitVanished(root, bases.saved)) {
    return { untouched: [] }
  }
  const [amended, repaired] = await Promise.all([
    planRecordChanges(root, planDir, bases.saved, approved),
    planRecordChanges(root, planDir, bases.saved, bases.current),
  ])
  const touched = new Set(repaired.map((change) => change.path))
  return {
    untouched: [...new Set(amended.map((change) => change.path))].filter(
      (path) => !touched.has(path),
    ),
    authorization: await droppedAuthorizationEntries(root, planDir, {
      saved: bases.saved,
      approved,
    }),
  }
}

/** What one carrying commit writes of an amendment into the published record. */
interface CarriedRecord {
  /** The record files the repair left as the saved base had them, carried whole. */
  untouched: readonly string[]
  /** The authorization record the repair changed, with the amendment's missing entries appended. */
  authorization?: { path: string; text: string }
}

/**
 * Commit, on the base branch checked out in `root`, the amended text of each record file in
 * `untouched` that a repair left as the saved base had it, so the repaired published record can
 * supersede the run's in-run amendment `approved` without reverting it. Each file takes the
 * amendment's requirements and keeps the published record's own status fields and run notes, as a
 * repair copying it by hand would. `authorization` is the authorization record a repair changed,
 * with the amendment's entries it lacks already appended. Only these paths are committed; nothing
 * else in the checkout is staged.
 * @returns The new head, or undefined, with nothing written, when the amendment deleted one of
 *   the files: the host carries a requirement, never a deletion.
 */
async function carryUntouchedAmendment(
  root: string,
  planDir: string,
  approved: string,
  { untouched, authorization }: CarriedRecord,
): Promise<string | undefined> {
  const carried = await mapSequentially(untouched, async (path) => {
    const amended = await showIfPresent(root, approved, path)
    if (amended === undefined) {
      return
    }
    const published = await showIfPresent(root, "HEAD", path)
    return { path, text: repairedPlanDocument(path, amended, published, planDir) }
  })
  const documents = carried.filter((document) => document !== undefined)
  if (documents.length < untouched.length) {
    return undefined
  }
  if (authorization !== undefined) {
    documents.push(authorization)
  }
  const paths = documents.map((document) => document.path)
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

export { amendmentToCarry, carryUntouchedAmendment }

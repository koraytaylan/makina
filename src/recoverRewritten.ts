/** Re-anchors a saved run whose recorded commits a history rewrite deleted from the repository. */
import type { Checkpoint } from "./checkpointTypes.ts"
import { countOf } from "./countText.ts"
import { asRefusal } from "./errorMessage.ts"
import { MERGED_AS_KEY } from "./externalKeys.ts"
import { gitOk, gitOkWithInput } from "./git.ts"
import { isAncestor, OBJECT_ID_PATTERN, resolveRevision } from "./gitRepository.ts"
import { showIfPresent } from "./gitTree.ts"
import { readFrontmatter } from "./planFrontmatter.ts"
import { taskPacketRelPath } from "./planPaths.ts"
import { forEachSequentially } from "./sequential.ts"
import type { Plan } from "./types.ts"

/** Separates the fields of one `patch-id` output line. */
const WHITESPACE = /\s+/u
/** Separates the fields of one `git log` record; `-z` separates the records themselves. */
const LOG_FIELD_SEPARATOR = "\u001f"

/** What re-anchoring changed in a saved run, each change worded for the recovery report. */
interface Reanchoring {
  notes: string[]
  /** Whether the checkpoint now differs from the saved one, so the recovery must be written. */
  changed: boolean
}

/** The replacement landings proved for a saved run, and which of them replace a rebased commit. */
interface RederivedLandings {
  landings: Map<string, string>
  /** Tasks whose saved commit still exists but was replayed (rebased) onto the plan branch. */
  replayed: string[]
}

/** The current base head a run is re-pinned to, and how a vanished approved amendment revision is treated. */
interface ReanchorOptions {
  head: string
  /** Set only by a host-driven repair, whose reviewed published record supersedes the amendment. */
  repairSupersedesAmendment?: boolean
}

/**
 * Whether `oid` is a well-formed object ID that names no commit in the repository: its
 * history was rewritten and the old objects were pruned. A malformed value or a commit
 * that still exists is never lost, so ancestry judges it as before.
 */
async function commitVanished(root: string, oid: string | undefined): Promise<boolean> {
  return (
    oid !== undefined &&
    OBJECT_ID_PATTERN.test(oid) &&
    (await resolveRevision(root, `${oid}^{commit}`)) === undefined
  )
}

/** The landing a task packet records under `merged_as`, when it records a string. */
function recordedLanding(packet: string): string | undefined {
  const recorded = readFrontmatter(packet)?.meta[MERGED_AS_KEY]
  return typeof recorded === "string" ? recorded : undefined
}

/**
 * The patch identity `git patch-id --stable` gives one commit's change, so a rebased copy of
 * a commit compares equal to its original. Undefined for a commit with no diff or no identity.
 */
async function patchIdentity(root: string, oid: string): Promise<string | undefined> {
  const diff = await gitOk(root, [
    "log",
    "-p",
    "--no-merges",
    "--no-color",
    "--no-ext-diff",
    "-1",
    oid,
  ])
  const [identity] = (await gitOkWithInput(root, ["patch-id", "--stable"], diff)).split(WHITESPACE)
  return identity || undefined
}

/** The commits the integration branch holds beyond `base`, newest first along its first parents. */
async function firstParentHistory(
  root: string,
  head: string,
  base: string,
): Promise<{ parents: string[]; subject: string }[]> {
  const listing = await gitOk(root, [
    "log",
    "--first-parent",
    "-z",
    `--format=%P${LOG_FIELD_SEPARATOR}%s`,
    head,
    `^${base}`,
  ])
  return listing
    .split("\0")
    .filter(Boolean)
    .map((record) => {
      const [parents = "", subject = ""] = record.split(LOG_FIELD_SEPARATOR)
      return { parents: parents.split(" ").filter(Boolean), subject }
    })
}

/**
 * The task revision a rewritten integration branch landed for each done task whose recorded
 * landing no longer proves it. Two shapes are re-derived, each only on proof:
 * - a vanished landing: a rewrite keeps every commit's content and shape, so the host's own
 *   `chore: land task <id>` merge still names the task revision as its second parent, and the
 *   task packet at the integration head still carries the exact old `merged_as`;
 * - a landing that still exists but is no longer on the plan branch: a rebase replayed the
 *   task revision as a patch-equivalent commit, which the task packet at the head names as its
 *   `merged_as`, and which carries the same patch identity as the saved commit.
 * Anything else is refused, never guessed.
 * @throws {Error} A `refused:` error naming the task whose landing cannot be re-derived.
 */
async function rewrittenLandings(
  root: string,
  plan: Plan,
  checkpoint: Checkpoint,
  base: string,
): Promise<RederivedLandings> {
  const lost: [string, string][] = []
  const displaced: [string, string][] = []
  await forEachSequentially(Object.entries(checkpoint.tasks), async ([id, progress]) => {
    const { landingOid } = progress
    if (progress.stage !== "done" || !landingOid) {
      return
    }
    if (await commitVanished(root, landingOid)) {
      lost.push([id, landingOid])
    } else if (OBJECT_ID_PATTERN.test(landingOid)) {
      displaced.push([id, landingOid])
    }
  })
  const rederived: RederivedLandings = { landings: new Map(), replayed: [] }
  if (lost.length === 0 && displaced.length === 0) {
    return rederived
  }
  const refusal = (id: string, oid: string, reason: string) =>
    new Error(
      asRefusal(
        `landing ${oid} of task ${id} no longer exists in this repository and ${checkpoint.planBranch} gives no replacement: ${reason}`,
      ),
    )
  const displacedRefusal = (id: string, oid: string, reason: string) =>
    new Error(
      asRefusal(
        `landing ${oid} of task ${id} is not on ${checkpoint.planBranch} and no patch-equivalent commit there replaces it: ${reason}`,
      ),
    )
  const head = await resolveRevision(root, `refs/heads/${checkpoint.planBranch}^{commit}`)
  if (head === undefined) {
    const [first = ["", ""]] = [...lost, ...displaced]
    throw refusal(first[0], first[1], "the branch is missing")
  }
  let history: { parents: string[]; subject: string }[] = []
  if (lost.length > 0) {
    history = await firstParentHistory(root, head, base)
  }
  /** The task's packet on the plan branch head, judged as the proof of its landing. */
  const packetOf = (id: string) => {
    const task = plan.tasks.find((candidate) => candidate.id === id)
    if (!task) {
      throw new Error(asRefusal(`saved task ${id} is absent from the published plan`))
    }
    return showIfPresent(root, head, `${checkpoint.planDir}/${taskPacketRelPath(task.file)}`)
  }
  await forEachSequentially(lost, async ([id, oid]) => {
    // A landing merge has exactly two parents: the integration head, then the task revision.
    const revisions: string[] = []
    for (const entry of history) {
      const [, revision, ...extra] = entry.parents
      if (entry.subject === `chore: land task ${id}` && revision && extra.length === 0) {
        revisions.push(revision)
      }
    }
    const [revision] = revisions
    if (revisions.length !== 1 || revision === undefined) {
      throw refusal(id, oid, `it holds ${revisions.length} landing merges of the task, not one`)
    }
    const packet = await packetOf(id)
    if (packet === undefined || readFrontmatter(packet)?.meta[MERGED_AS_KEY] !== oid) {
      throw refusal(id, oid, "its task record does not carry the saved landing")
    }
    rederived.landings.set(id, revision)
  })
  await forEachSequentially(displaced, async ([id, oid]) => {
    if (await isAncestor(root, oid, head)) {
      return
    }
    const packet = await packetOf(id)
    const replacement = packet === undefined ? undefined : recordedLanding(packet)
    if (replacement === undefined || replacement === "" || replacement === oid) {
      throw displacedRefusal(id, oid, "its task record names no other landing")
    }
    if (!(OBJECT_ID_PATTERN.test(replacement) && (await isAncestor(root, replacement, head)))) {
      throw displacedRefusal(
        id,
        oid,
        `its task record's landing ${replacement} is not on the branch`,
      )
    }
    const [saved, current] = await Promise.all([
      patchIdentity(root, oid),
      patchIdentity(root, replacement),
    ])
    if (saved === undefined || saved !== current) {
      throw displacedRefusal(
        id,
        oid,
        `its task record's landing ${replacement} does not carry the same change`,
      )
    }
    rederived.landings.set(id, replacement)
    rederived.replayed.push(id)
  })
  return rederived
}

/**
 * Re-anchor a saved run onto the repository's current history after a rewrite deleted the
 * commits it recorded, mutating `checkpoint` only once every proof held: a vanished saved
 * `base` is pinned to `head`, each done task's vanished landing is replaced by the task
 * revision its own landing merge and record prove, and a vanished approved amendment
 * revision is superseded by the repaired published record. Recorded commits that still
 * exist are never touched, so an ancestry judgement keeps refusing a base that merely moved.
 * @returns What changed, for the recovery report.
 * @throws {Error} A `refused:` error when a landing cannot be proved from the integration
 *   branch, or when an amendment revision vanished outside a host-driven repair.
 */
async function reanchorRewrittenRun(
  root: string,
  plan: Plan,
  checkpoint: Checkpoint,
  options: ReanchorOptions,
): Promise<Reanchoring> {
  const { head } = options
  const baseVanished = await commitVanished(root, checkpoint.base)
  const amendmentVanished = await commitVanished(root, checkpoint.planApproved)
  if (amendmentVanished && !options.repairSupersedesAmendment) {
    throw new Error(
      asRefusal(
        `the approved amendment revision ${checkpoint.planApproved} of ${plan.slug} no longer exists in this repository; only a repair, which an independent review judges, can supersede it with the published plan record`,
      ),
    )
  }
  const { landings, replayed } = await rewrittenLandings(root, plan, checkpoint, head)
  const notes: string[] = []
  if (baseVanished) {
    notes.push(
      `the saved base ${checkpoint.base} no longer exists, so the run is pinned to ${head}`,
    )
    checkpoint.base = head
  }
  if (amendmentVanished) {
    notes.push(
      `the approved amendment revision ${checkpoint.planApproved} no longer exists, so the published plan record supersedes it`,
    )
    checkpoint.planApproved = undefined
  }
  for (const [id, progress] of Object.entries(checkpoint.tasks)) {
    const landingOid = landings.get(id)
    if (landingOid) {
      progress.landingOid = landingOid
    }
  }
  const deleted = landings.size - replayed.length
  if (deleted > 0) {
    notes.push(
      `${countOf(deleted, "deleted task landing")} re-derived from the landing merges on ${checkpoint.planBranch}`,
    )
  }
  if (replayed.length > 0) {
    notes.push(
      `${countOf(replayed.length, "rebased task landing")} re-derived as the patch-equivalent commit on ${checkpoint.planBranch}`,
    )
  }
  return { notes, changed: notes.length > 0 }
}

export { commitVanished, reanchorRewrittenRun }

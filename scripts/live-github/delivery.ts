/** The delivery round of the live GitHub check: a pushed branch, its request, its feedback and its merge. */
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { followRemoteBase } from "@makina/core/baseFollow.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { gitOk } from "@makina/core/git.ts"
import { fetchRemoteCommit, pushCommit } from "@makina/core/gitRemote.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import type { DeliveryService } from "@makina/core/services.ts"
import { deliveryService } from "@makina/core/services.ts"
import { type LiveCheck, record, settled } from "./liveCheck.ts"

/** The plan branch the round delivers. */
const BRANCH = "plan/0001-live-check"
/** GitHub's own spelling of how a request is merged. */
const MERGE_METHOD_KEY = "merge_method"
/** What a trusted reviewer writes; it must come back from the forge as a note. */
const REVIEW_NOTE = "A note from the reviewer of the live check."

/** Commit one new file on `BRANCH`, cut from the base the clone is on, and answer the base and the commit. */
async function planCommit(root: string): Promise<{ base: string; commit: string }> {
  const base = (await gitOk(root, ["branch", "--show-current"])).trim()
  await gitOk(root, ["switch", "--quiet", "--create", BRANCH])
  await writeFile(join(root, "live-check.txt"), "Delivered by the live check.\n")
  const commit = await commitAll(root, "feat: the live check's plan", { withoutHooks: true })
  await gitOk(root, ["switch", "--quiet", base])
  return { base, commit }
}

/**
 * The plan's head is pushed by URL, a request is opened once and found again, a trusted comment
 * comes back as feedback while the one makina posted, named by its id, never does, the request's
 * head ref fetches the pushed commit, and its merge is followed ({@link mergedAndFollowed}).
 */
async function deliveryRound(live: LiveCheck): Promise<void> {
  const { api, check, root } = live
  const service = await deliveryService(live)
  check(service.kind === "github", "the remote's host names GitHub as the forge")
  const { forge } = service
  const { base, commit } = await planCommit(root)
  await pushCommit(root, { url: service.pushUrl, commit, branch: BRANCH })
  check((await forge.findRequest(BRANCH)) === undefined, "a pushed branch has no request yet")
  const draft = {
    branch: BRANCH,
    base,
    title: "The live check's plan",
    body: "Opened by the live check.",
    draft: false,
  }
  const opened = await forge.openRequest(draft)
  check(opened.state === "open" && opened.head === commit, "the request opens on the pushed commit")
  const found = await forge.findRequest(BRANCH)
  check(
    found?.number === opened.number,
    "the open request is found by its branch, so none is opened twice",
  )
  const posted = await forge.comment(opened.number, "A comment from the live check.")
  const review = { event: "COMMENT", body: REVIEW_NOTE }
  await api.send("POST", `/pulls/${opened.number}/reviews`, review, undefined)
  const feedback = await forge.feedback(opened.number, { after: undefined, own: [posted] })
  const bodies = feedback.notes.map((note) => note.body)
  check(
    bodies.includes(REVIEW_NOTE),
    "a comment by an account that may write comes back as feedback",
  )
  check(bodies.length === 1, "the comment makina posted is left out of the feedback by its id")
  check(!feedback.changesRequested, "a comment alone asks for no changes")
  const later = await forge.feedback(opened.number, { after: feedback.cursor, own: [posted] })
  check(later.notes.length === 0, "the cursor leaves out what was read")
  // GitHub creates the request's own ref a moment after the request, so an absent ref is read again.
  const head = await settled(
    () =>
      fetchRemoteCommit(root, service.fetchUrl, forge.headRef(opened.number)).catch(errorMessage),
    (fetched) => fetched === commit,
  )
  check(head === commit, "the request's head ref fetches the pushed commit", `; it gave ${head}`)
  await mergedAndFollowed(live, { service, number: opened.number, base, commit })
}

/** What the merge of the round's request is judged by. */
interface Delivered {
  readonly service: DeliveryService
  readonly number: number
  readonly base: string
  /** The commit the round pushed as the request's head. */
  readonly commit: string
}

/**
 * The request is squash-merged on the service and reads as merged; the remote base moved to a
 * commit the service holds, and the clone's base follows it past the local commit the squash
 * replaced. The service names no merge commit under the API version the client asks for, so none
 * is required.
 */
async function mergedAndFollowed(live: LiveCheck, delivered: Delivered): Promise<void> {
  const { api, check, root } = live
  const { service, number, base, commit } = delivered
  const baseRef = `refs/heads/${base}`
  const before = await fetchRemoteCommit(root, service.fetchUrl, baseRef)
  await api.send("PUT", `/pulls/${number}/merge`, { [MERGE_METHOD_KEY]: "squash" }, undefined)
  const merged = await settled(
    () => service.forge.readRequest(number),
    (request) => request.state === "merged",
  )
  check(merged.state === "merged", "a merged request reads as merged", `; it was ${merged.state}`)
  const landed = await settled(
    () => fetchRemoteCommit(root, service.fetchUrl, baseRef),
    (head) => head !== before,
  )
  check(landed !== before, "the merge moved the remote base")
  check(
    merged.merged === undefined || merged.merged === landed,
    "a merge commit, where the service names one, is the remote base",
  )
  const tip = record(await api.send("GET", `/commits/${landed}`, undefined, undefined), "a commit")
  check(tip.sha === landed, "the remote base's commit exists on the service")
  // The plan's commit is on the local base, as a run leaves it; the squash on the remote base replaced it.
  await gitOk(root, ["merge", "--quiet", "--ff-only", commit])
  const target = { baseBranch: base, remoteBase: landed, mergedHead: commit }
  const follow = await followRemoteBase(root, target)
  check(
    follow.kind === "moved",
    "the local base follows the squash-merged remote base",
    `; it was ${follow.kind}`,
  )
  check((await revParse(root, "HEAD")) === landed, "the local base is at the remote base")
}

export { deliveryRound }

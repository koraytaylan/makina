/** The records the loopback GitLab of `fakeGitlab.ts` holds, and the JSON GitLab's REST API v4 renders them as. */
import {
  ACCESS_LEVEL_KEY,
  CREATED_AT_KEY,
  DETAILED_MERGE_STATUS_KEY,
  HAS_CONFLICTS_KEY,
  LINK_HEADER,
  MEMBERSHIP_STATE_KEY,
  MERGE_COMMIT_SHA_KEY,
  NEW_LINE_KEY,
  NEW_PATH_KEY,
  PER_PAGE_KEY,
  PROJECT_ID_KEY,
  SOURCE_BRANCH_KEY,
  SOURCE_PROJECT_ID_KEY,
  SQUASH_COMMIT_SHA_KEY,
  TARGET_BRANCH_KEY,
  WEB_URL_KEY,
  X_NEXT_PAGE_HEADER,
} from "../src/externalKeys.ts"

/** A GitLab user as a note's author or a member names them. */
interface FakeUser {
  readonly id: number
  readonly username: string
}

/** A project member: `accessLevel` is GitLab's number (30 Developer), `state` its member state. */
interface FakeMember extends FakeUser {
  readonly accessLevel: number
  readonly state?: string
  readonly membershipState?: string
}

type FakeRequestState = "opened" | "closed" | "merged" | "locked"

interface FakeMergeRequest {
  readonly iid: number
  state: FakeRequestState
  readonly sourceBranch: string
  readonly targetBranch: string
  readonly sourceProjectId: number
  readonly title: string
  readonly description: string
  sha: string
  mergeCommitSha: string | null
  squashCommitSha: string | null
  hasConflicts: boolean
}

/** A note to add: `at` is any timestamp text GitLab could send, an offset included. */
interface FakeNoteInput {
  readonly author: FakeUser
  readonly body: string
  readonly at?: string
  /** A diff note on `file`, at `line` of its new version when given. */
  readonly file?: string
  readonly line?: number
}

interface FakeNote extends FakeNoteInput {
  readonly id: number
  readonly at: string
  readonly system: boolean
  readonly resolvable: boolean
  resolved: boolean
}

interface FakeDiscussion {
  readonly id: string
  readonly iid: number
  readonly notes: FakeNote[]
}

/** The spacing of the projects' global merge request ids, so a global id never equals an iid. */
const GLOBAL_ID_STRIDE = 1000

/** A merge request as GitLab's REST API renders it. */
function mergeRequestJson(
  request: FakeMergeRequest,
  projectId: number,
  webRoot: string,
): Record<string, unknown> {
  let detailed = "mergeable"
  if (request.hasConflicts) {
    detailed = "conflict"
  }
  return {
    id: projectId * GLOBAL_ID_STRIDE + request.iid,
    iid: request.iid,
    [PROJECT_ID_KEY]: projectId,
    [SOURCE_PROJECT_ID_KEY]: request.sourceProjectId,
    title: request.title,
    description: request.description,
    state: request.state,
    draft: request.title.startsWith("Draft:"),
    [SOURCE_BRANCH_KEY]: request.sourceBranch,
    [TARGET_BRANCH_KEY]: request.targetBranch,
    sha: request.sha,
    [MERGE_COMMIT_SHA_KEY]: request.mergeCommitSha,
    [SQUASH_COMMIT_SHA_KEY]: request.squashCommitSha,
    [HAS_CONFLICTS_KEY]: request.hasConflicts,
    [DETAILED_MERGE_STATUS_KEY]: detailed,
    [WEB_URL_KEY]: `${webRoot}/-/merge_requests/${request.iid}`,
  }
}

function positionJson(note: FakeNote): Record<string, unknown> | undefined {
  if (note.file === undefined) {
    return undefined
  }
  return {
    [NEW_PATH_KEY]: note.file,
    [NEW_LINE_KEY]: note.line ?? null,
  }
}

function noteJson(note: FakeNote): Record<string, unknown> {
  const json: Record<string, unknown> = {
    id: note.id,
    body: note.body,
    author: { id: note.author.id, username: note.author.username, name: note.author.username },
    [CREATED_AT_KEY]: note.at,
    system: note.system,
    resolvable: note.resolvable,
  }
  if (note.resolvable) {
    json.resolved = note.resolved
  }
  const position = positionJson(note)
  if (position !== undefined) {
    json.type = "DiffNote"
    json.position = position
  }
  return json
}

function discussionJson(discussion: FakeDiscussion): Record<string, unknown> {
  return { id: discussion.id, notes: discussion.notes.map(noteJson) }
}

function memberJson(member: FakeMember): Record<string, unknown> {
  const json: Record<string, unknown> = {
    id: member.id,
    username: member.username,
    state: member.state ?? "active",
    [ACCESS_LEVEL_KEY]: member.accessLevel,
  }
  if (member.membershipState !== undefined) {
    json[MEMBERSHIP_STATE_KEY] = member.membershipState
  }
  return json
}

/** One page of `entries` for `url`, with GitLab's `Link` (`rel="next"`) and `x-next-page` headers. */
function pageReply(entries: readonly unknown[], url: URL, pageSize: number): Response {
  const requested = Number(url.searchParams.get(PER_PAGE_KEY) ?? pageSize)
  const size = Math.max(1, Math.min(requested, pageSize))
  const page = Math.max(1, Number(url.searchParams.get("page") ?? 1))
  const slice = entries.slice((page - 1) * size, page * size)
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-page": String(page),
  }
  headers["x-per-page"] = String(size)
  headers[X_NEXT_PAGE_HEADER] = ""
  if (page * size < entries.length) {
    const next = new URL(url)
    next.searchParams.set("page", String(page + 1))
    headers[X_NEXT_PAGE_HEADER] = String(page + 1)
    headers[LINK_HEADER] = `<${next.href}>; rel="next"`
  }
  return new Response(JSON.stringify(slice), { headers })
}

export type {
  FakeDiscussion,
  FakeMember,
  FakeMergeRequest,
  FakeNote,
  FakeNoteInput,
  FakeRequestState,
  FakeUser,
}
export { discussionJson, memberJson, mergeRequestJson, noteJson, pageReply }

/** The in-memory state of the loopback GitLab of `fakeGitlab.ts` and the changes a test makes to it. */
import type { FakeGitlabIssue } from "./fakeGitlabIssues.ts"
import type {
  FakeDiscussion,
  FakeMember,
  FakeMergeRequest,
  FakeNote,
  FakeNoteInput,
  FakeUser,
} from "./fakeGitlabRecords.ts"

interface FakeGitlabOptions {
  readonly project: string
  readonly token: string
  /** Entries per listing page at most, whatever `per_page` asks; small values exercise paging. */
  readonly pageSize?: number
  /** The project's numeric id. */
  readonly projectId?: number
  /** The user the token belongs to, who writes the notes the forge posts. */
  readonly botUser?: FakeUser
}

/** The fake's state, shared with its routes. */
interface FakeGitlabState {
  readonly options: Required<FakeGitlabOptions>
  readonly mergeRequests: Map<number, FakeMergeRequest>
  readonly discussions: FakeDiscussion[]
  readonly members: Map<number, FakeMember>
  readonly issues: Map<number, FakeGitlabIssue>
  readonly nextNoteId: () => number
  readonly noteTime: (at: string | undefined) => string
  readonly webRoot: string
}

/** A merge request to add: its source branch, and any field that differs from the defaults. */
type FakeMergeRequestInput = Partial<FakeMergeRequest> & { readonly sourceBranch: string }

/** Entries per listing page by default. */
const DEFAULT_PAGE_SIZE = 20
/** The project id by default. */
const DEFAULT_PROJECT_ID = 1
/** The token's user by default. */
const DEFAULT_BOT: FakeUser = { id: 900, username: "makina-bot" }
/** The id before the first note's; each note takes the next. */
const FIRST_NOTE_ID = 100
/** The time before the first note added without one; each later note is a second after. */
const FIRST_NOTE_MS = Date.parse("2026-01-01T00:00:00Z")
/** Milliseconds between two notes added without a time. */
const NOTE_SPACING_MS = 1000
/** The width of a SHA-1 commit id. */
const COMMIT_ID_WIDTH = 40

/** A commit id made of `seed`'s digits, so tests can predict it. */
function fakeCommit(seed: number): string {
  return String(seed).padStart(COMMIT_ID_WIDTH, "0")
}

/** The web address merge requests link to; never requested. */
const WEB_HOST = "https://gitlab.test"

function fakeGitlabState(options: FakeGitlabOptions): FakeGitlabState {
  let noteId = FIRST_NOTE_ID
  let clock = FIRST_NOTE_MS
  return {
    options: {
      project: options.project,
      token: options.token,
      pageSize: options.pageSize ?? DEFAULT_PAGE_SIZE,
      projectId: options.projectId ?? DEFAULT_PROJECT_ID,
      botUser: options.botUser ?? DEFAULT_BOT,
    },
    mergeRequests: new Map(),
    discussions: [],
    members: new Map(),
    issues: new Map(),
    nextNoteId: () => {
      noteId += 1
      return noteId
    },
    noteTime: (at) => {
      clock += NOTE_SPACING_MS
      return at ?? new Date(clock).toISOString()
    },
    webRoot: `${WEB_HOST}/${options.project}`,
  }
}

function existing<T>(found: T | undefined, what: string): T {
  if (found === undefined) {
    throw new Error(`the fake GitLab holds no ${what}`)
  }
  return found
}

function mergeRequestOf(gitlab: FakeGitlabState, iid: number): FakeMergeRequest {
  return existing(gitlab.mergeRequests.get(iid), `merge request ${iid}`)
}

function discussionOf(gitlab: FakeGitlabState, iid: number, id: string): FakeDiscussion {
  const found = gitlab.discussions.find((entry) => entry.iid === iid && entry.id === id)
  return existing(found, `discussion ${id} on merge request ${iid}`)
}

/** Add a merge request (opened, from the project itself, to `main`) and answer its iid. */
function addMergeRequest(gitlab: FakeGitlabState, input: FakeMergeRequestInput): number {
  const iid = gitlab.mergeRequests.size + 1
  gitlab.mergeRequests.set(iid, {
    iid,
    state: "opened",
    targetBranch: "main",
    sourceProjectId: gitlab.options.projectId,
    title: `Merge ${input.sourceBranch}`,
    description: "",
    sha: fakeCommit(iid),
    mergeCommitSha: null,
    squashCommitSha: null,
    hasConflicts: false,
    ...input,
  })
  return iid
}

/** Add `note` to `discussion`, with the next id and its own or the next time. */
function addNote(
  gitlab: FakeGitlabState,
  discussion: FakeDiscussion,
  note: FakeNoteInput,
  kind: { readonly system: boolean; readonly resolvable: boolean },
): FakeNote {
  const added: FakeNote = {
    ...note,
    ...kind,
    id: gitlab.nextNoteId(),
    at: gitlab.noteTime(note.at),
    resolved: false,
  }
  discussion.notes.push(added)
  return added
}

/** A new, empty discussion on the merge request `iid`. */
function openDiscussion(gitlab: FakeGitlabState, iid: number): FakeDiscussion {
  mergeRequestOf(gitlab, iid)
  const added: FakeDiscussion = {
    id: `discussion-${gitlab.discussions.length + 1}`,
    iid,
    notes: [],
  }
  gitlab.discussions.push(added)
  return added
}

/** The changes a test makes to the discussions and members between calls. */
function discussionChanges(gitlab: FakeGitlabState) {
  return {
    /** A discussion opened by `note`, resolvable like a review thread when asked; answers its id. */
    addDiscussion: (
      iid: number,
      note: FakeNoteInput,
      kind: { resolvable?: boolean } = {},
    ): string => {
      const added = openDiscussion(gitlab, iid)
      addNote(gitlab, added, note, { system: false, resolvable: kind.resolvable ?? false })
      return added.id
    },
    /** A reply in the discussion `id`, resolvable when the discussion is; answers the note's id. */
    reply: (iid: number, id: string, note: FakeNoteInput): number => {
      const thread = discussionOf(gitlab, iid, id)
      const resolvable = thread.notes.some((entry) => entry.resolvable)
      return addNote(gitlab, thread, note, { system: false, resolvable }).id
    },
    /** A system note by the token's user, in a discussion of its own. */
    addSystemNote: (iid: number, body: string, at?: string): void => {
      const note = { author: gitlab.options.botUser, body, at }
      addNote(gitlab, openDiscussion(gitlab, iid), note, { system: true, resolvable: false })
    },
    resolve: (iid: number, id: string): void => {
      for (const note of discussionOf(gitlab, iid, id).notes) {
        note.resolved = note.resolvable
      }
    },
    addMember: (member: FakeMember): void => {
      gitlab.members.set(member.id, member)
    },
    removeMember: (userId: number): void => {
      gitlab.members.delete(userId)
    },
  }
}

/** The changes a test makes to the merge requests between calls. */
function requestChanges(gitlab: FakeGitlabState) {
  const at = (iid: number): FakeMergeRequest => mergeRequestOf(gitlab, iid)
  return {
    /** The live record of the merge request `iid`. */
    mergeRequest: at,
    addMergeRequest: (input: FakeMergeRequestInput): number => addMergeRequest(gitlab, input),
    /** Merge with the squash and merge commits given; neither is a fast-forward merge. */
    merge: (iid: number, commits: { squashCommit?: string; mergeCommit?: string } = {}): void => {
      const merged = at(iid)
      merged.state = "merged"
      merged.squashCommitSha = commits.squashCommit ?? null
      merged.mergeCommitSha = commits.mergeCommit ?? null
    },
    close: (iid: number): void => {
      at(iid).state = "closed"
    },
    /** GitLab's short-lived state while a merge is in progress. */
    lock: (iid: number): void => {
      at(iid).state = "locked"
    },
    setHead: (iid: number, sha: string): void => {
      at(iid).sha = sha
    },
    setConflicted: (iid: number, conflicted: boolean): void => {
      at(iid).hasConflicts = conflicted
    },
  }
}

export type { FakeGitlabOptions, FakeGitlabState, FakeMergeRequestInput }
export {
  addMergeRequest,
  addNote,
  discussionChanges,
  fakeCommit,
  fakeGitlabState,
  mergeRequestOf,
  openDiscussion,
  requestChanges,
}

/**
 * The forge port: what request delivery needs from the service that hosts a repository's pull or
 * merge requests. Each adapter talks to its service over the bounded HTTP client and returns only
 * what it validated.
 */

/** Where a request stands on its forge. */
type RequestState = "open" | "merged" | "closed"

/** One pull or merge request as its forge reports it. */
interface ChangeRequest {
  /** The number people call it by: a pull request number or a merge request iid. */
  readonly number: number
  readonly url: string
  readonly state: RequestState
  /** The commit at the tip of the request's head branch, as the forge has it. */
  readonly head: string
  /** The branch the request merges into, as the forge has it now: a person may change it. */
  readonly target: string
  /** The commit the merge put on the base branch, once merged and when the forge names it. */
  readonly merged?: string
  /** Set when the forge reports that the request cannot merge into its base as it stands. */
  readonly conflicted?: true
}

/** What opening a request needs; `branch` already exists on the forge's repository. */
interface RequestDraft {
  readonly branch: string
  readonly base: string
  readonly title: string
  readonly body: string
  readonly draft: boolean
}

/**
 * One piece of review feedback from a person the forge says may write to the repository. Its text
 * is that person's own and reaches a role only as quoted data.
 */
interface ReviewNote {
  readonly id: string
  readonly author: string
  /** The ISO 8601 UTC time the forge recorded, which orders the notes and is the cursor's unit. */
  readonly at: string
  readonly body: string
  /** The file a note is attached to, relative to the repository root. */
  readonly file?: string
  /** The line of `file` in the request's head a note is attached to. */
  readonly line?: number
}

/** The trusted review feedback of one request after a cursor. */
interface ReviewFeedback {
  /** IDs judged at the cursor time, retained alongside it on disk. */
  readonly boundary?: readonly string[] | undefined
  /** IDs to remember on a successful push while more notes remain at the original cursor. */
  readonly answered?: readonly string[]
  readonly outstanding?: number
  /** Whether a trusted reviewer asked for changes after the cursor; a comment alone never does. */
  readonly changesRequested: boolean
  /** Oldest outstanding trusted notes that fit both role packets. */
  readonly notes: readonly ReviewNote[]
  /**
   * The cursor that leaves out everything judged here: all that was read, or only what came before
   * the first feedback by a person the read could not ask about. The one given when nothing was.
   */
  readonly cursor: string | undefined
}

/** What one read of a request's feedback leaves out. */
interface FeedbackRead {
  /** IDs already seen at `after`. Legacy timestamps alone exclude the entire second. */
  readonly boundary?: readonly string[] | undefined
  /** Already answered in prior batches of this request, after the cursor. */
  readonly answered?: readonly string[] | undefined
  /** The cursor of the feedback already handled; undefined reads from the request's beginning. */
  readonly after: string | undefined
  /**
   * The ids of the notes the host itself posted on the request, as {@link Forge.comment} answered
   * them. They are never feedback: a posted text carries nothing that tells it from a person's.
   */
  readonly own: readonly string[]
}

/** One repository's requests on one forge. Every operation honors `signal` and never returns unvalidated data. */
interface Forge {
  /** The service's name as a person reads it. */
  readonly name: "GitHub" | "GitLab" | "Azure DevOps"
  /** What this forge calls a request, in a sentence: "pull request" or "merge request". */
  readonly requestNoun: string
  /** Prefer a request to the intended base. Return a conflicting one when it is the only choice so delivery can refuse it. */
  readonly findRequest: (
    branch: string,
    signal?: AbortSignal,
    base?: string,
  ) => Promise<ChangeRequest | undefined>
  readonly openRequest: (draft: RequestDraft, signal?: AbortSignal) => Promise<ChangeRequest>
  readonly readRequest: (number: number, signal?: AbortSignal) => Promise<ChangeRequest>
  /** The trusted feedback recorded after `read.after`, without the notes `read.own` names. */
  readonly feedback: (
    number: number,
    read: FeedbackRead,
    signal?: AbortSignal,
  ) => Promise<ReviewFeedback>
  /**
   * Post `text` on the request with nothing added to it, and answer the id of the note it became,
   * as a {@link ReviewNote} of that note would name it.
   */
  readonly comment: (number: number, text: string, signal?: AbortSignal) => Promise<string>
  /** The ref the forge keeps for the request's head, which outlives a deleted head branch. */
  readonly headRef: (number: number) => string
}

export type {
  ChangeRequest,
  FeedbackRead,
  Forge,
  RequestDraft,
  RequestState,
  ReviewFeedback,
  ReviewNote,
}

/** Lowest number on the intended target, falling back to the lowest conflicting request. */
export function preferredRequest<T extends Pick<ChangeRequest, "number" | "target">>(
  requests: readonly T[],
  base?: string,
): T | undefined {
  let best: T | undefined
  for (const request of requests) {
    if (best === undefined || (request.target === base && best.target !== base)) {
      best = request
    } else if (
      (request.target === base) === (best.target === base) &&
      request.number < best.number
    ) {
      best = request
    }
  }
  return best
}

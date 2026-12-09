/** Opening a pull request in the loopback GitHub (`fakeGithub.ts`): the pull request and its issue entry. */
import { type FakeStore, stamp, takeNumber } from "./fakeGithubState.ts"

/** What a pull request is opened with, in the loopback GitHub (`fakeGithub.ts`). */
interface PullDraft {
  readonly branch: string
  readonly base?: string
  readonly title?: string
  readonly body?: string
  readonly draft?: boolean
  readonly at?: string
}

/** Open a pull request of a pushed branch, and its issue entry; its number. */
function openPull(store: FakeStore, draft: PullDraft): number {
  const head = store.branches.get(draft.branch)
  if (head === undefined) {
    throw new Error(`the fake GitHub has no branch ${draft.branch}; push it first`)
  }
  const number = takeNumber(store)
  const createdAt = stamp(store, draft.at)
  const title = draft.title ?? draft.branch
  const body = draft.body ?? ""
  store.pulls.set(number, {
    ...{ number, title, body, branch: draft.branch, base: draft.base ?? "main", head },
    ...{ draft: draft.draft ?? false, state: "open", merged: false, mergeCommit: null },
    ...{ mergeable: null, createdAt },
  })
  store.issues.set(number, {
    ...{ number, title, body, labels: [], assignees: [], milestone: null },
    ...{ state: "open", stateReason: null, parent: null },
    ...{ createdAt, updatedAt: createdAt, pullRequest: true },
  })
  return number
}

export type { PullDraft }
export { openPull }

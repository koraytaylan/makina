/** The test API of the loopback GitHub (`fakeGithub.ts`): what a test reads and changes in its store. */
import type { FakeGithub } from "./fakeGithub.ts"
import { remember } from "./fakeGithubPeople.ts"
import { openPull } from "./fakeGithubPulls.ts"
import { type FakeStore, stamp, takeId, takeNumber } from "./fakeGithubState.ts"

function lookup<T>(map: ReadonlyMap<number, T>, number: number, noun: string): T {
  const found = map.get(number)
  if (found === undefined) {
    throw new Error(`the fake GitHub has no ${noun} ${number}`)
  }
  return found
}

type IssueControls = Pick<
  FakeGithub,
  | "addIssue"
  | "issue"
  | "closeIssue"
  | "addComment"
  | "comments"
  | "setBlockers"
  | "refuseDependencies"
>

function issueControls(store: FakeStore): IssueControls {
  return {
    addIssue: (issue) => {
      const number = takeNumber(store)
      const createdAt = stamp(store, issue.at)
      store.issues.set(number, {
        number,
        title: issue.title,
        body: issue.body ?? null,
        labels: [...(issue.labels ?? [])],
        assignees: [...(issue.assignees ?? [])],
        milestone: issue.milestone ?? null,
        state: "open",
        stateReason: null,
        parent: issue.parent ?? null,
        createdAt,
        updatedAt: createdAt,
        pullRequest: false,
      })
      return number
    },
    issue: (number) => lookup(store.issues, number, "issue"),
    closeIssue: (number) => {
      const issue = lookup(store.issues, number, "issue")
      issue.state = "closed"
      issue.stateReason = "completed"
    },
    addComment: (number, comment) => {
      lookup(store.issues, number, "issue")
      const at = stamp(store, comment.at)
      const id = takeId(store)
      const { author, body } = comment
      remember(store.people, author)
      store.comments.push({ id, issue: number, author, body, createdAt: at, updatedAt: at })
      return id
    },
    comments: (number) => store.comments.filter((comment) => comment.issue === number),
    setBlockers: (number, blockers) => {
      lookup(store.issues, number, "issue")
      store.blockers.set(number, [...blockers])
    },
    refuseDependencies: (status) => {
      store.dependenciesStatus = status
    },
  }
}

type PullControls = Pick<
  FakeGithub,
  "pushBranch" | "openPullRequest" | "pullRequest" | "merge" | "retarget" | "close" | "setMergeable"
>

function pullControls(store: FakeStore): PullControls {
  const pull = (number: number) => lookup(store.pulls, number, "pull request")
  return {
    pushBranch: (branch, sha) => {
      store.branches.set(branch, sha)
      for (const open of store.pulls.values()) {
        if (open.branch === branch && open.state === "open") {
          open.head = sha
        }
      }
    },
    openPullRequest: (draft) => openPull(store, draft),
    pullRequest: pull,
    merge: (number, commit) => {
      Object.assign(pull(number), {
        state: "closed",
        merged: true,
        mergeCommit: commit ?? null,
        mergeable: null,
      })
      lookup(store.issues, number, "issue").state = "closed"
    },
    retarget: (number, base) => {
      pull(number).base = base
    },
    close: (number) => {
      pull(number).state = "closed"
      lookup(store.issues, number, "issue").state = "closed"
    },
    setMergeable: (number, mergeable) => {
      pull(number).mergeable = mergeable
    },
  }
}

type ReviewControls = Pick<FakeGithub, "submitReview" | "addReviewComment">

function reviewControls(store: FakeStore): ReviewControls {
  const pull = (number: number) => lookup(store.pulls, number, "pull request")
  return {
    submitReview: (number, review) => {
      pull(number)
      let submittedAt: string | undefined
      if (review.state !== "PENDING") {
        submittedAt = stamp(store, review.at)
      }
      const id = takeId(store)
      const { author, state } = review
      remember(store.people, author)
      store.reviews.push({ id, pull: number, author, state, body: review.body ?? "", submittedAt })
      return id
    },
    addReviewComment: (number, comment) => {
      pull(number)
      const at = stamp(store, comment.at)
      const id = takeId(store)
      const { author, body, path, line } = comment
      const review = store.reviews.find((submitted) => submitted.id === comment.review)
      remember(store.people, author)
      store.reviewComments.push({
        ...{ id, pull: number, author, body, path, line, review: review?.id ?? null },
        ...{ createdAt: at, updatedAt: comment.updatedAt ?? at },
      })
      return id
    },
  }
}

export { issueControls, pullControls, reviewControls }

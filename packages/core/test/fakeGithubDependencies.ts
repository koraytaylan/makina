/**
 * Issue dependencies of the loopback GitHub (`fakeGithub.ts`): the issues each issue is blocked by, as
 * `GET /issues/<n>/dependencies/blocked_by` lists them, and the answer of a server without the API.
 */
import { REPOSITORY_URL_KEY } from "../src/externalKeys.ts"
import { type FakeIssue, type FakeStore, issueJson, type WebSite } from "./fakeGithubState.ts"
import { issueAddress, relatedIssueJson } from "./fakeGithubSubIssues.ts"

/** An issue another issue is blocked by. */
interface FakeBlocker {
  readonly number: number
  /** `owner/name` of the repository that holds it; default the fake's own, whose issue it is. */
  readonly repository?: string
}

/** An issue of another repository, as far as a blocked-by listing writes one. */
function foreignIssue(blocker: FakeBlocker, repository: string): FakeIssue {
  return {
    number: blocker.number,
    title: `Issue ${blocker.number} of ${repository}`,
    body: null,
    labels: [],
    assignees: [],
    milestone: null,
    state: "open",
    stateReason: null,
    parent: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    pullRequest: false,
  }
}

/** The blockers of issue `number`, in the order a test set them, as GitHub's listing writes them. */
function blockersJson(store: FakeStore, number: number, site: WebSite): Record<string, unknown>[] {
  return (store.blockers.get(number) ?? []).map((blocker) => {
    const own = store.issues.get(blocker.number)
    if (blocker.repository === undefined && own !== undefined) {
      return relatedIssueJson(store, own, site)
    }
    const repository = blocker.repository ?? site.repository
    const elsewhere = { origin: site.origin, repository }
    return {
      ...issueJson(foreignIssue(blocker, repository), elsewhere),
      url: issueAddress(elsewhere, blocker.number),
      [REPOSITORY_URL_KEY]: `${site.origin}/repos/${repository}`,
    }
  })
}

export type { FakeBlocker }
export { blockersJson }

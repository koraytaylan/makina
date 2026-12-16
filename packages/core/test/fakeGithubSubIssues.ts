/**
 * Sub-issues of the loopback GitHub (`fakeGithub.ts`): how an issue's JSON names its parent, its
 * repository and the sub-issues it counts, and the listing of an issue's sub-issues.
 */
import {
  PARENT_ISSUE_URL_KEY,
  REPOSITORY_URL_KEY,
  SUB_ISSUES_SUMMARY_KEY,
} from "../src/externalKeys.ts"
import { type FakeIssue, type FakeStore, issueJson, type WebSite } from "./fakeGithubState.ts"

/** The API address of the fake's repository. */
function repositoryAddress(site: WebSite): string {
  return `${site.origin}/repos/${site.repository}`
}

/** The API address of an issue; null for no issue. */
function issueAddress(site: WebSite, number: number | null): string | null {
  if (number === null) {
    return null
  }
  return `${repositoryAddress(site)}/issues/${number}`
}

/** The sub-issues of issue `number`, in number order. */
function subIssuesOf(store: FakeStore, number: number): FakeIssue[] {
  return [...store.issues.values()]
    .filter((issue) => issue.parent === number)
    .sort((left, right) => left.number - right.number)
}

/** An issue as GitHub writes it, with its own address and its relation to other issues. */
function relatedIssueJson(
  store: FakeStore,
  issue: FakeIssue,
  site: WebSite,
): Record<string, unknown> {
  const subIssues = subIssuesOf(store, issue.number)
  return {
    ...issueJson(issue, site),
    url: issueAddress(site, issue.number),
    [REPOSITORY_URL_KEY]: repositoryAddress(site),
    [PARENT_ISSUE_URL_KEY]: issueAddress(site, issue.parent),
    [SUB_ISSUES_SUMMARY_KEY]: {
      total: issue.reportedSubIssues ?? subIssues.length,
      completed: subIssues.filter((sub) => sub.state === "closed").length,
    },
  }
}

/** The sub-issues of issue `number`, open and closed, as GitHub's listing writes them. */
function subIssuesJson(store: FakeStore, number: number, site: WebSite): Record<string, unknown>[] {
  return subIssuesOf(store, number).map((issue) => relatedIssueJson(store, issue, site))
}

export { issueAddress, relatedIssueJson, subIssuesJson }

import { expect, test } from "bun:test"
import { planSelected } from "../src/sourceFilter.ts"
import { plansLeftOutText, sourceSelection } from "../src/sourceSelection.ts"
import { parsedLines } from "./configRefusal.ts"

const GITHUB = ["[github]", 'token_env = "GITHUB_TOKEN"', 'repository = "owner/name"']
const GITLAB = ["[gitlab]", 'token_env = "GITLAB_TOKEN"', 'project = "group/sub/name"']
/** How many unfinished plans a filter leaves out in the left-out clause's tests. */
const LEFT_OUT = 2
const GITHUB_SOURCE = ["[source]", 'kind = "github"', 'approve = "manual"']

test("the plan records select the approved plans, narrowed by a title filter", () => {
  expect(sourceSelection(parsedLines())).toBe("the approved plans")
  expect(sourceSelection(parsedLines("[source]", 'kind = "plans"', 'title = "billing"'))).toBe(
    'the approved plans whose title or slug contains "billing"',
  )
})

test("a GitHub source names its repository and each condition in force", () => {
  expect(sourceSelection(parsedLines(...GITHUB, ...GITHUB_SOURCE))).toBe(
    'GitHub issues of owner/name labelled "makina"',
  )
  expect(sourceSelection(parsedLines(...GITHUB, ...GITHUB_SOURCE, 'assignee = "@octocat"'))).toBe(
    'GitHub issues of owner/name labelled "makina" and assigned to octocat',
  )
  const every = [
    'labels = ["makina", "ready", "small"]',
    'assignee = "octocat"',
    'milestone = "Sprint 12"',
    'title = "bill \\"ing\\""',
  ]
  expect(sourceSelection(parsedLines(...GITHUB, ...GITHUB_SOURCE, ...every))).toBe(
    'GitHub issues of owner/name labelled "makina", "ready" and "small", assigned to octocat, in the milestone "Sprint 12" and whose title contains "bill \\"ing\\""',
  )
})

test("a GitLab source names its project, and a source without one names the remote it reads", () => {
  const gitlab = ["[source]", 'kind = "gitlab"', 'approve = "manual"', "labels = []"]
  expect(sourceSelection(parsedLines(...GITLAB, ...gitlab, 'milestone = "M1"'))).toBe(
    'GitLab issues of group/sub/name in the milestone "M1"',
  )
  expect(
    sourceSelection(parsedLines("[github]", 'token_env = "GITHUB_TOKEN"', ...GITHUB_SOURCE)),
  ).toBe('GitHub issues of the repository of the remote origin labelled "makina"')
})

test("an Azure DevOps source names its project, tags and iteration", () => {
  const azure = ["[azure]", 'token_env = "AZURE_DEVOPS_TOKEN"', 'project = "Web"']
  const source = ["[source]", 'kind = "azure"', 'approve = "manual"']
  expect(sourceSelection(parsedLines(...azure, ...source))).toBe(
    'Azure DevOps work items of Web tagged "makina"',
  )
  const every = ['assignee = "ada@example.com"', "milestone = 'Web\\Sprint 1'"]
  expect(sourceSelection(parsedLines(...azure, ...source, 'labels = ["a", "b"]', ...every))).toBe(
    'Azure DevOps work items of Web tagged "a" and "b", assigned to ada@example.com and in the iteration "Web\\\\Sprint 1"',
  )
  expect(
    sourceSelection(
      parsedLines(
        "[azure]",
        'token_env = "AZURE_DEVOPS_TOKEN"',
        ...source,
        "labels = []",
        'milestone = "M"',
      ),
    ),
  ).toBe('Azure DevOps work items of the repository of the remote origin in the iteration "M"')
})

test("a Jira source names its filter", () => {
  const jira = [
    "[jira]",
    'site = "https://example.atlassian.net"',
    'email_env = "E"',
    'token_env = "T"',
  ]
  const source = ["[source]", 'kind = "jira"', 'approve = "manual"', 'jql = "project = ABC"']
  expect(sourceSelection(parsedLines(...jira, ...source))).toBe(
    'Jira items the filter "project = ABC" admits',
  )
})

test("the left-out clause counts the plans a filter leaves out, and is absent without any", () => {
  expect(plansLeftOutText({ title: "billing" }, LEFT_OUT)).toBe(
    `the plan filter source.title = "billing" leaves out ${LEFT_OUT} unfinished plans`,
  )
  expect(plansLeftOutText({ title: "billing" }, 1)).toBe(
    'the plan filter source.title = "billing" leaves out 1 unfinished plan',
  )
  expect(plansLeftOutText({ title: "billing" }, 0)).toBeUndefined()
  expect(plansLeftOutText(undefined, LEFT_OUT)).toBeUndefined()
})

test("a plan filter matches the title or the slug, case ignored", () => {
  const plan = { slug: "0007-invoice-totals", title: "Billing: fix the totals" }
  expect(planSelected(undefined, plan)).toBe(true)
  expect(planSelected({ title: "BILLING" }, plan)).toBe(true)
  expect(planSelected({ title: "invoice" }, plan)).toBe(true)
  expect(planSelected({ title: "payroll" }, plan)).toBe(false)
})

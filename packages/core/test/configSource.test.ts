import { expect, test } from "bun:test"
import { MAX_FILTER_TEXT_CHARACTERS } from "../src/configIssueFilter.ts"
import { parsedLines, refusal } from "./configRefusal.ts"

const GITHUB = ["[github]", 'token_env = "GITHUB_TOKEN"']
const JIRA = [
  "[jira]",
  'site = "https://example.atlassian.net"',
  'email_env = "E"',
  'token_env = "T"',
]
const GITLAB = ["[gitlab]", 'token_env = "GITLAB_TOKEN"']
const GITHUB_SOURCE = ["[source]", 'kind = "github"', 'approve = "manual"']
const AZURE = ["[azure]", 'token_env = "AZURE_DEVOPS_TOKEN"']
const AZURE_SOURCE = ["[source]", 'kind = "azure"', 'approve = "manual"']
const GITLAB_SOURCE = ["[source]", 'kind = "gitlab"', 'approve = "manual"']
const JIRA_SOURCE = ["[source]", 'kind = "jira"', 'approve = "automatic"', 'jql = "project = ABC"']
const APPROVE_REFUSAL =
  "factory.toml: source.approve must be 'manual' or 'automatic' and has no default: 'manual' waits for a person to approve each plan, 'automatic' approves it in code once it has passed review"

test("no [source] and kind plans both leave the source absent", () => {
  expect(parsedLines().source).toBeUndefined()
  expect(parsedLines("[source]", 'kind = "plans"').source).toBeUndefined()
})

test("[source] kind plans takes only a title, which filters the plans the modes choose", () => {
  expect(refusal("[source]", 'kind = "plans"', 'approve = "manual"')).toBe(
    'factory.toml: source.approve is not a setting; [source] with kind = "plans" takes kind, title',
  )
  const filtered = parsedLines("[source]", 'kind = "plans"', 'title = "billing"')
  expect(filtered.source).toBeUndefined()
  expect(filtered.planFilter).toEqual({ title: "billing" })
  expect(parsedLines("[source]", 'kind = "plans"').planFilter).toBeUndefined()
  expect(parsedLines().planFilter).toBeUndefined()
})

test("[source] kind plans refuses a blank, malformed or overlong title", () => {
  const plans = ["[source]", 'kind = "plans"']
  expect(refusal(...plans, 'title = " "')).toBe("factory.toml: source.title must be non-empty text")
  expect(refusal(...plans, "title = 3")).toBe("factory.toml: source.title must be non-empty text")
  expect(refusal(...plans, `title = "${"t".repeat(MAX_FILTER_TEXT_CHARACTERS + 1)}"`)).toBe(
    `factory.toml: source.title must be at most ${MAX_FILTER_TEXT_CHARACTERS} characters`,
  )
})

test("[source] needs a kind it knows", () => {
  const kindRefusal =
    "factory.toml: source.kind must be 'plans', 'github', 'gitlab', 'azure', 'jira'"
  expect(refusal("[source]")).toBe(kindRefusal)
  expect(refusal("[source]", 'kind = "linear"')).toBe(kindRefusal)
  expect(refusal("[source]", "kind = 4")).toBe(kindRefusal)
  expect(refusal('source = "github"')).toBe("factory.toml: source must be a table")
})

test("[source] github and gitlab take labels that default to makina", () => {
  expect(parsedLines(...GITHUB, ...GITHUB_SOURCE).source).toEqual({
    kind: "github",
    approve: "manual",
    labels: ["makina"],
  })
  expect(parsedLines(...GITLAB, ...GITLAB_SOURCE, 'labels = ["bot work", "ready"]').source).toEqual(
    { kind: "gitlab", approve: "manual", labels: ["bot work", "ready"] },
  )
  expect(
    parsedLines(...GITHUB, "[source]", 'kind = "github"', 'approve = "automatic"').source,
  ).toMatchObject({ approve: "automatic" })
})

test("[source] github and gitlab refuse a missing service table and an unset approve", () => {
  expect(refusal(...GITHUB_SOURCE)).toBe(
    "factory.toml: source.kind 'github' needs a [github] table",
  )
  expect(refusal(...GITHUB, ...GITLAB_SOURCE)).toBe(
    "factory.toml: source.kind 'gitlab' needs a [gitlab] table",
  )
  expect(refusal(...GITHUB, "[source]", 'kind = "github"')).toBe(APPROVE_REFUSAL)
  expect(refusal(...GITLAB, "[source]", 'kind = "gitlab"', 'approve = "yes"')).toBe(APPROVE_REFUSAL)
})

test("[source] github and gitlab refuse the former single label by naming labels", () => {
  const replaced =
    'factory.toml: source.label is replaced by source.labels, a list of the labels every issue must carry, such as labels = ["makina"]'
  expect(refusal(...GITHUB, ...GITHUB_SOURCE, 'label = "makina"')).toBe(replaced)
  expect(refusal(...GITLAB, ...GITLAB_SOURCE, 'label = "makina"')).toBe(replaced)
})

test("[source] github refuses a key of the jira kind as unknown", () => {
  expect(refusal(...GITHUB, ...GITHUB_SOURCE, 'jql = "x"')).toBe(
    'factory.toml: source.jql is not a setting; [source] with kind = "github" takes kind, approve, labels, assignee, milestone, title',
  )
})

test("[source] jira takes a filter and optional transitions", () => {
  expect(parsedLines(...JIRA, ...JIRA_SOURCE).source).toEqual({
    kind: "jira",
    approve: "automatic",
    jql: "project = ABC",
  })
  expect(
    parsedLines(...JIRA, ...JIRA_SOURCE, 'started = "In Progress"', 'done = "Done"').source,
  ).toEqual({
    kind: "jira",
    approve: "automatic",
    jql: "project = ABC",
    started: "In Progress",
    done: "Done",
  })
})

test("[source] jira refuses a missing service table, approve and filter, and blank names", () => {
  const head = [...JIRA, "[source]", 'kind = "jira"']
  expect(refusal(...JIRA_SOURCE)).toBe("factory.toml: source.kind 'jira' needs a [jira] table")
  expect(refusal(...head, 'jql = "x"')).toBe(APPROVE_REFUSAL)
  expect(refusal(...head, 'approve = "manual"')).toBe(
    "factory.toml: source.jql is required when source.kind is 'jira'",
  )
  const body = [...head, 'approve = "manual"']
  expect(refusal(...body, 'jql = ""')).toBe("factory.toml: source.jql must be non-empty text")
  expect(refusal(...body, 'jql = "x"', 'started = ""')).toBe(
    "factory.toml: source.started must be non-empty text",
  )
  expect(refusal(...body, 'jql = "x"', 'done = ""')).toBe(
    "factory.toml: source.done must be non-empty text",
  )
})

test("[source] jira refuses a key of the github kind as unknown", () => {
  expect(refusal(...JIRA, ...JIRA_SOURCE, 'label = "makina"')).toBe(
    'factory.toml: source.label is not a setting; [source] with kind = "jira" takes kind, approve, jql, started, done',
  )
})

test("[source] azure takes tags, an account, an iteration, a title and the states it moves items to", () => {
  expect(parsedLines(...AZURE, ...AZURE_SOURCE).source).toEqual({
    kind: "azure",
    approve: "manual",
    labels: ["makina"],
  })
  expect(
    parsedLines(
      ...AZURE,
      ...AZURE_SOURCE,
      'labels = ["bot work"]',
      'assignee = "ada@example.com"',
      'milestone = "Web\\\\Sprint 1"',
      'title = "billing"',
      'started = "Active"',
      'done = "Closed"',
    ).source,
  ).toEqual({
    kind: "azure",
    approve: "manual",
    labels: ["bot work"],
    assignee: "ada@example.com",
    milestone: "Web\\Sprint 1",
    title: "billing",
    started: "Active",
    done: "Closed",
  })
})

test("[source] azure refuses a missing service table, an unset approve and blank states", () => {
  expect(refusal(...AZURE_SOURCE)).toBe("factory.toml: source.kind 'azure' needs a [azure] table")
  expect(refusal(...AZURE, "[source]", 'kind = "azure"')).toBe(APPROVE_REFUSAL)
  expect(refusal(...AZURE, ...AZURE_SOURCE, 'started = ""')).toBe(
    "factory.toml: source.started must be non-empty text",
  )
  expect(refusal(...AZURE, ...AZURE_SOURCE, 'done = ""')).toBe(
    "factory.toml: source.done must be non-empty text",
  )
})

test("[source] azure refuses the jira kind's key and github's states as unknown, listing its own", () => {
  expect(refusal(...AZURE, ...AZURE_SOURCE, 'jql = "x"')).toBe(
    'factory.toml: source.jql is not a setting; [source] with kind = "azure" takes kind, approve, labels, assignee, milestone, title, started, done',
  )
  expect(refusal(...GITHUB, ...GITHUB_SOURCE, 'done = "Closed"')).toBe(
    'factory.toml: source.done is not a setting; [source] with kind = "github" takes kind, approve, labels, assignee, milestone, title',
  )
})

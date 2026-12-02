import { expect, test } from "bun:test"
import { parsedLines, refusal } from "./configRefusal.ts"

const GITHUB = ["[github]", 'token_env = "GITHUB_TOKEN"']
const JIRA = [
  "[jira]",
  'site = "https://example.atlassian.net"',
  'email_env = "E"',
  'token_env = "T"',
]
const GITHUB_SOURCE = ["[source]", 'kind = "github"', 'approve = "manual"']
const JIRA_SOURCE = ["[source]", 'kind = "jira"', 'approve = "automatic"', 'jql = "project = ABC"']
const APPROVE_REFUSAL =
  "factory.toml: source.approve must be 'manual' or 'automatic' and has no default: 'manual' waits for a person to approve each plan, 'automatic' approves it in code once it has passed review"

test("no [source] and kind plans both leave the source absent", () => {
  expect(parsedLines().source).toBeUndefined()
  expect(parsedLines("[source]", 'kind = "plans"').source).toBeUndefined()
})

test("[source] kind plans takes no other key", () => {
  expect(refusal("[source]", 'kind = "plans"', 'approve = "manual"')).toBe(
    'factory.toml: source.approve is not a setting; [source] with kind = "plans" takes kind',
  )
})

test("[source] needs a kind it knows", () => {
  const kindRefusal = "factory.toml: source.kind must be 'plans', 'github', 'jira'"
  expect(refusal("[source]")).toBe(kindRefusal)
  expect(refusal("[source]", 'kind = "linear"')).toBe(kindRefusal)
  expect(refusal("[source]", "kind = 4")).toBe(kindRefusal)
  expect(refusal('source = "github"')).toBe("factory.toml: source must be a table")
})

test("[source] github takes a label that defaults to makina", () => {
  expect(parsedLines(...GITHUB, ...GITHUB_SOURCE).source).toEqual({
    kind: "github",
    approve: "manual",
    label: "makina",
  })
  expect(parsedLines(...GITHUB, ...GITHUB_SOURCE, 'label = "bot work"').source).toEqual({
    kind: "github",
    approve: "manual",
    label: "bot work",
  })
  expect(
    parsedLines(...GITHUB, "[source]", 'kind = "github"', 'approve = "automatic"').source,
  ).toMatchObject({ approve: "automatic" })
})

test("[source] github refuses a missing service table, an unset approve and a bad label", () => {
  expect(refusal(...GITHUB_SOURCE)).toBe(
    "factory.toml: source.kind 'github' needs a [github] table",
  )
  expect(refusal(...GITHUB, "[source]", 'kind = "github"')).toBe(APPROVE_REFUSAL)
  expect(refusal(...GITHUB, "[source]", 'kind = "github"', 'approve = "yes"')).toBe(APPROVE_REFUSAL)
  const text = [...GITHUB, ...GITHUB_SOURCE]
  expect(refusal(...text, 'label = "a,b"')).toBe(
    "factory.toml: source.label must not contain a comma",
  )
  expect(refusal(...text, 'label = " "')).toBe("factory.toml: source.label must be non-empty text")
  expect(refusal(...text, "label = 3")).toBe("factory.toml: source.label must be non-empty text")
})

test("[source] github refuses a key of the jira kind as unknown", () => {
  expect(refusal(...GITHUB, ...GITHUB_SOURCE, 'jql = "x"')).toBe(
    'factory.toml: source.jql is not a setting; [source] with kind = "github" takes kind, approve, label',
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

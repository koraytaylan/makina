import { expect, test } from "bun:test"
import { MAX_FILTER_TEXT_CHARACTERS, MAX_SOURCE_LABELS } from "../src/configIssueFilter.ts"
import { parsedLines, refusal } from "./configRefusal.ts"

const GITHUB = ["[github]", 'token_env = "GITHUB_TOKEN"']
const GITLAB = ["[gitlab]", 'token_env = "GITLAB_TOKEN"']
const AZURE = ["[azure]", 'token_env = "AZURE_DEVOPS_TOKEN"']
const AZURE_SOURCE = ["[source]", 'kind = "azure"', 'approve = "manual"']
const SOURCE = ["[source]", 'kind = "github"', 'approve = "manual"']
const GITLAB_SOURCE = ["[source]", 'kind = "gitlab"', 'approve = "automatic"']
const TOO_LONG = "x".repeat(MAX_FILTER_TEXT_CHARACTERS + 1)
const TRUST_REFUSAL =
  "factory.toml: source.labels may be empty only beside source.assignee or source.milestone: a label, an assignee and a milestone can be set only by people the repository trusts with that, while anyone who may open an issue chooses its title, so a title alone, or no condition at all, would let strangers hand makina work"

function github(...lines: string[]) {
  return parsedLines(...GITHUB, ...SOURCE, ...lines).source
}

function githubRefusal(...lines: string[]): string {
  return refusal(...GITHUB, ...SOURCE, ...lines)
}

test("each condition is taken alone, and an assignee is stored without its @", () => {
  expect(github('assignee = "@octocat"')).toEqual({
    kind: "github",
    approve: "manual",
    labels: ["makina"],
    assignee: "octocat",
  })
  expect(github('assignee = "mona.lisa_2-b"')).toMatchObject({ assignee: "mona.lisa_2-b" })
  expect(github('milestone = "Sprint 12"')).toMatchObject({ milestone: "Sprint 12" })
  expect(github('title = "billing"')).toMatchObject({ title: "billing" })
})

test("every condition is taken together, on GitHub and on GitLab", () => {
  const lines = [
    'labels = ["makina", "ready"]',
    'assignee = "octocat"',
    'milestone = "Sprint 12"',
    'title = "billing"',
  ]
  const filter = {
    labels: ["makina", "ready"],
    assignee: "octocat",
    milestone: "Sprint 12",
    title: "billing",
  }
  expect(github(...lines)).toEqual({ kind: "github", approve: "manual", ...filter })
  expect(parsedLines(...GITLAB, ...GITLAB_SOURCE, ...lines).source).toEqual({
    kind: "gitlab",
    approve: "automatic",
    ...filter,
  })
})

test("no label is taken beside an assignee or a milestone", () => {
  expect(github("labels = []", 'assignee = "octocat"')).toMatchObject({
    labels: [],
    assignee: "octocat",
  })
  expect(github("labels = []", 'milestone = "Sprint 12"')).toMatchObject({
    labels: [],
    milestone: "Sprint 12",
  })
})

test("no label is refused alone or beside a title only, since anyone who opens an issue chooses its title", () => {
  expect(githubRefusal("labels = []")).toBe(TRUST_REFUSAL)
  expect(githubRefusal("labels = []", 'title = "billing"')).toBe(TRUST_REFUSAL)
  expect(refusal(...GITLAB, ...GITLAB_SOURCE, "labels = []")).toBe(TRUST_REFUSAL)
})

test("labels must be a bounded list of distinct, non-blank labels without a comma", () => {
  const listRefusal = `factory.toml: source.labels must be a list of at most ${MAX_SOURCE_LABELS} labels`
  expect(githubRefusal('labels = "makina"')).toBe(listRefusal)
  const many = Array.from({ length: MAX_SOURCE_LABELS + 1 }, (_entry, index) => `"l${index}"`)
  expect(githubRefusal(`labels = [${many.join(", ")}]`)).toBe(listRefusal)
  expect(githubRefusal('labels = ["a", " "]')).toBe(
    "factory.toml: source.labels must be non-empty text",
  )
  expect(githubRefusal("labels = [3]")).toBe("factory.toml: source.labels must be non-empty text")
  expect(githubRefusal(`labels = ["${TOO_LONG}"]`)).toBe(
    `factory.toml: source.labels must be at most ${MAX_FILTER_TEXT_CHARACTERS} characters`,
  )
  expect(githubRefusal('labels = ["a,b"]')).toBe(
    "factory.toml: source.labels must not hold a comma, which both services read as a separator between labels",
  )
  expect(githubRefusal('labels = ["Ready", "ready"]')).toBe(
    'factory.toml: source.labels lists "ready" twice',
  )
})

test("an assignee must be one account name", () => {
  const nameRefusal =
    "factory.toml: source.assignee must be one account name, with or without a leading @: letters, digits, '.', '_' and '-', without spaces or commas"
  expect(githubRefusal('assignee = " "')).toBe(
    "factory.toml: source.assignee must be non-empty text",
  )
  expect(githubRefusal("assignee = 7")).toBe("factory.toml: source.assignee must be non-empty text")
  expect(githubRefusal('assignee = "octo cat"')).toBe(nameRefusal)
  expect(githubRefusal('assignee = "octo,cat"')).toBe(nameRefusal)
  expect(githubRefusal('assignee = "@"')).toBe(nameRefusal)
  expect(githubRefusal(`assignee = "${TOO_LONG}"`)).toBe(nameRefusal)
})

test("an assignee that selects by whether issues are assigned is refused", () => {
  expect(githubRefusal('assignee = "none"')).toBe(
    'factory.toml: source.assignee "none" would select issues by whether they are assigned, not to whom; name one account',
  )
  expect(githubRefusal('assignee = "*"')).toBe(
    "factory.toml: source.assignee must be one account name, with or without a leading @: letters, digits, '.', '_' and '-', without spaces or commas",
  )
})

test("a milestone and a title must be non-blank text within their cap", () => {
  for (const key of ["milestone", "title"]) {
    expect(githubRefusal(`${key} = ""`)).toBe(`factory.toml: source.${key} must be non-empty text`)
    expect(githubRefusal(`${key} = ["a"]`)).toBe(
      `factory.toml: source.${key} must be non-empty text`,
    )
    expect(githubRefusal(`${key} = "${TOO_LONG}"`)).toBe(
      `factory.toml: source.${key} must be at most ${MAX_FILTER_TEXT_CHARACTERS} characters`,
    )
  }
})

function azure(...lines: string[]) {
  return parsedLines(...AZURE, ...AZURE_SOURCE, ...lines).source
}

function azureRefusal(...lines: string[]): string {
  return refusal(...AZURE, ...AZURE_SOURCE, ...lines)
}

test("an Azure DevOps assignee is a sign-in name, kept whole, with its @ and its domain", () => {
  expect(azure('assignee = "ada@example.com"')).toMatchObject({ assignee: "ada@example.com" })
  expect(azure('assignee = "CONTOSO\\\\ada"')).toMatchObject({ assignee: "CONTOSO\\ada" })
})

test("an Azure DevOps assignee that would break a query or name nobody is refused", () => {
  const refused =
    "factory.toml: source.assignee must be one account's sign-in name, such as ada@example.com, without spaces, quotes or commas"
  for (const value of ["Ada Lovelace", "ada'x@example.com", 'ada\\"x', "a,b", "a;b"]) {
    expect(azureRefusal(`assignee = "${value}"`)).toBe(refused)
  }
  expect(azureRefusal('assignee = ""')).toBe("factory.toml: source.assignee must be non-empty text")
})

test("an Azure DevOps tag holds no semicolon, which separates tags, and the trust rule still holds", () => {
  expect(azureRefusal('labels = ["a;b"]')).toBe(
    "factory.toml: source.labels must not hold a ';', which Azure Boards reads as a separator between tags",
  )
  expect(github('labels = ["a;b"]')).toMatchObject({ labels: ["a;b"] })
  expect(azureRefusal("labels = []")).toBe(TRUST_REFUSAL)
  expect(azure("labels = []", 'milestone = "Web\\\\Sprint 1"')).toMatchObject({ labels: [] })
})

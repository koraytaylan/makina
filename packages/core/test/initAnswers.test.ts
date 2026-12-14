import { expect, test } from "bun:test"
import { INIT_ANSWER_KEYS, initFlags, parseInitArguments } from "../src/initAnswers.ts"

test("an argument with no flags is the folder, spaces kept", () => {
  expect(parseInitArguments("")).toEqual({
    folder: "",
    answers: {},
    setup: false,
    skipCheck: false,
  })
  expect(parseInitArguments("  my new project ")).toEqual({
    folder: "my new project",
    answers: {},
    setup: false,
    skipCheck: false,
  })
})

test("flags follow an optional folder and quoted values keep their spaces and escapes", () => {
  const parsed = parseInitArguments(
    'new project --source jira --jql "project = ABC AND label = \\"makina\\"" --site https://x.atlassian.net --setup',
  )
  expect(parsed.folder).toBe("new project")
  expect(parsed.setup).toBe(true)
  expect(parsed.answers).toEqual({
    source: "jira",
    jql: 'project = ABC AND label = "makina"',
    site: "https://x.atlassian.net",
  })
  expect(parseInitArguments("--source plans").folder).toBe("")
})

test("a folder that holds a double dash inside a word is not flags", () => {
  expect(parseInitArguments("a--b/c").folder).toBe("a--b/c")
})

test("a stray word, an unknown flag, a missing value and a repeated flag are refused naming the flag", () => {
  expect(() => parseInitArguments("--source jira extra")).toThrow("unexpected word")
  expect(() => parseInitArguments("--colour red")).toThrow("unknown flag --colour")
  expect(() => parseInitArguments("--checked")).toThrow("unknown flag --checked")
  expect(() => parseInitArguments("--source")).toThrow("--source needs a value")
  expect(() => parseInitArguments("--source --approve manual")).toThrow("--source needs a value")
  expect(() => parseInitArguments("--source jira --source github")).toThrow(
    "--source is given twice",
  )
})

test("flags written from answers read back as the same answers", () => {
  const answers = {
    source: "jira",
    jql: 'project = "A B" \\ done',
    labels: "one, two",
    "token-env": "JIRA_TOKEN",
  }
  expect(parseInitArguments(initFlags(answers)).answers).toEqual(answers)
  expect(initFlags({})).toBe("")
  expect(INIT_ANSWER_KEYS).toContain("forge-token-env")
})

test("the Azure DevOps flags are answers, and flags written from them read back the same", () => {
  const answers = {
    source: "azure",
    approve: "manual",
    labels: "makina, ready",
    milestone: "Project\\Sprint 1",
    started: "Active",
    done: "Closed",
    "token-env": "AZURE_DEVOPS_TOKEN",
    "api-url": "https://dev.azure.com/org",
    project: "Project",
    repository: "Repo",
    reviewers: "ada@example.com, grace@example.com",
    forge: "azure",
  }
  expect(parseInitArguments(initFlags(answers)).answers).toEqual(answers)
  expect(INIT_ANSWER_KEYS).toContain("reviewers")
  expect(() => parseInitArguments("--reviewers a@b.c --reviewers d@e.f")).toThrow(
    "--reviewers is given twice",
  )
  expect(() => parseInitArguments("--reviewers")).toThrow("--reviewers needs a value")
  expect(() => parseInitArguments("--reviewer a@b.c")).toThrow(
    "unknown flag --reviewer; the init command takes",
  )
})

test("a quoted value that begins with a double dash is a value, so the flags written from any answers read back", () => {
  const answers = { jql: "--x", labels: "--a, b" }
  expect(parseInitArguments(initFlags(answers)).answers).toEqual(answers)
  expect(() => parseInitArguments("--jql --x")).toThrow("--jql needs a value")
  expect(() => parseInitArguments('--source plans "--guide" no')).toThrow(
    'unexpected word "--guide"',
  )
})

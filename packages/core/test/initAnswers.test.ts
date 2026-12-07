import { expect, test } from "bun:test"
import { INIT_ANSWER_KEYS, initFlags, parseInitArguments } from "../src/initAnswers.ts"

test("an argument with no flags is the folder, spaces kept", () => {
  expect(parseInitArguments("")).toEqual({ folder: "", answers: {}, setup: false })
  expect(parseInitArguments("  my new project ")).toEqual({
    folder: "my new project",
    answers: {},
    setup: false,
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

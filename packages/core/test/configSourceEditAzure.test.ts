/** The edit of a `[source]` table for Azure DevOps: what it writes, what it refuses and the table it asks a person to add. */
import { expect, test } from "bun:test"
import { editedSource, missingServiceTable, serviceTableExample } from "../src/configSourceEdit.ts"
import { errorMessage } from "../src/errorMessage.ts"

const AZURE_TABLE = ["[azure]", 'token_env = "AZURE_DEVOPS_TOKEN"']
const AZURE_SOURCE = {
  kind: "azure",
  approve: "automatic",
  labels: ["makina", "ready"],
  assignee: "ada@example.com",
  milestone: "Project\\Sprint 1",
  title: "billing",
  started: "Active",
  done: "Closed",
}

function lines(...text: string[]): string {
  return `${text.join("\n")}\n`
}

/** The message an edit of `text` with `source` is refused with, or an empty text when it is made. */
function refusal(text: string, source: unknown): string {
  try {
    editedSource(text, source)
  } catch (error) {
    return errorMessage(error)
  }
  return ""
}

test("an Azure DevOps source is written with its tags, iteration and the states it moves items to", () => {
  const edited = editedSource(lines(...AZURE_TABLE), AZURE_SOURCE)
  expect(edited.text).toBe(
    lines(
      ...AZURE_TABLE,
      "",
      "[source]",
      'kind = "azure"',
      'approve = "automatic"',
      'started = "Active"',
      'done = "Closed"',
      'labels = ["makina", "ready"]',
      'assignee = "ada@example.com"',
      'milestone = "Project\\\\Sprint 1"',
      'title = "billing"',
    ),
  )
  expect(edited.config.source).toMatchObject(AZURE_SOURCE)
  expect(editedSource(edited.text, AZURE_SOURCE).text).toBe(edited.text)
})

test.each([
  [
    "a query",
    { kind: "azure", approve: "manual", labels: ["makina"], jql: "project = ABC" },
    'jql is not a setting; [source] with kind = "azure" takes kind, approve, labels, assignee, milestone, title, started, done',
  ],
  [
    "a selection by title alone",
    { kind: "azure", approve: "manual", labels: [], title: "x" },
    "source.labels may be empty only beside source.assignee or source.milestone",
  ],
  [
    "no approval mode",
    { kind: "azure", labels: ["makina"] },
    "source.approve must be 'manual' or 'automatic' and has no default",
  ],
])(
  "an Azure DevOps source with %s is refused as the settings file would refuse it",
  (_name, source, message) => {
    const refused = refusal(lines(...AZURE_TABLE), source)
    expect(refused).toStartWith("factory.toml: ")
    expect(refused).toContain(message)
  },
)

test("a blank Azure Boards state is refused before the file is read", () => {
  expect(refusal("", { ...AZURE_SOURCE, done: " " })).toBe(
    "source.done must be text that is not blank",
  )
})

test("an Azure Boards state belongs to no other issue tracker", () => {
  const github = { kind: "github", approve: "manual", labels: ["makina"], started: "Active" }
  const refused = refusal(lines("[github]", 'token_env = "T"'), github)
  expect(refused).toStartWith("factory.toml: ")
  expect(refused).toContain("started is not a setting")
})

test("a source of Azure DevOps without its table is refused, and a table the file has is enough", () => {
  const source = { kind: "azure", approve: "manual", labels: ["makina"] }
  expect(refusal("", source)).toContain("source.kind 'azure' needs a [azure] table")
  expect(refusal(lines(...AZURE_TABLE), source)).toBe("")
})

test("the Azure DevOps table a source needs is named, with the example a person completes", () => {
  expect(missingServiceTable("", { kind: "azure" })).toBe("azure")
  expect(missingServiceTable(lines(...AZURE_TABLE), { kind: "azure" })).toBeUndefined()
  const example = serviceTableExample("azure")
  expect(example).toStartWith("[azure]\ntoken_env = ")
  expect(example).toContain("dev.azure.com")
  expect(example).toContain("/tfs/")
})

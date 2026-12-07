import { expect, test } from "bun:test"
import { editedConfig } from "../src/configEdit.ts"
import { ConfigEditError } from "../src/configEditValues.ts"

const EXPECTED_EDITED_CONCURRENCY = 3

const WITH_NEW_TABLES = `base_branch = "main"
concurrency = 1

[caps]
review_rounds = 7

[github]
token_env = "GITHUB_TOKEN"
repository = "acme/widgets"   # kept as written

[jira]
site = "https://example.atlassian.net"
email_env = "JIRA_EMAIL"
token_env = "JIRA_API_TOKEN"

[source]
kind = "jira"
approve = "manual"
jql = "project = ABC"

[delivery]
kind = "pull_request"
forge = "github"
draft = true

[watch]
poll_seconds = 120
`

test("editing a key keeps a file with the source and delivery tables byte for byte", () => {
  const edited = editedConfig(WITH_NEW_TABLES, { concurrency: EXPECTED_EDITED_CONCURRENCY })
  expect(edited.text).toBe(WITH_NEW_TABLES.replace("concurrency = 1", "concurrency = 3"))
  expect(edited.config.concurrency).toBe(EXPECTED_EDITED_CONCURRENCY)
  expect(edited.config.source).toMatchObject({ kind: "jira", approve: "manual" })
  expect(edited.config.delivery).toMatchObject({
    kind: "pull_request",
    forge: "github",
    draft: true,
  })
})

test("the editor still takes only its three keys, so no value reaches the new tables", () => {
  for (const key of ["github", "source", "delivery", "watch", "review_rounds"]) {
    expect(() => editedConfig(WITH_NEW_TABLES, { [key]: "x" })).toThrow(ConfigEditError)
  }
})

test("an edit of a file whose new table is invalid is refused with that table's message", () => {
  const broken = WITH_NEW_TABLES.replace('forge = "github"', 'forge = "gitlab"')
  expect(() => editedConfig(broken, { concurrency: 2 })).toThrow(
    "refusing to write settings that fail validation: factory.toml: delivery.forge 'gitlab' needs a [gitlab] table",
  )
})

const AZURE_TABLE_BODY = `[azure]
token_env = "AZURE_DEVOPS_TOKEN"
project = "Widgets"
reviewers = ["ada@example.com"]   # kept as written

`

const WITH_AZURE = `concurrency = 1

${AZURE_TABLE_BODY}[source]
kind = "azure"
approve = "manual"
labels = ["makina"]
started = "Active"

[delivery]
kind = "pull_request"
forge = "azure"
`

test("editing a key keeps the Azure DevOps table, source and delivery byte for byte, and the editor never writes them", () => {
  const edited = editedConfig(WITH_AZURE, { concurrency: EXPECTED_EDITED_CONCURRENCY })
  expect(edited.text).toBe(WITH_AZURE.replace("concurrency = 1", "concurrency = 3"))
  expect(edited.config.azure).toMatchObject({ project: "Widgets", reviewers: ["ada@example.com"] })
  expect(edited.config.source).toMatchObject({ kind: "azure", started: "Active" })
  expect(edited.config.delivery).toMatchObject({ forge: "azure" })
  expect(() => editedConfig(WITH_AZURE, { azure: "x" })).toThrow(ConfigEditError)
})

test("an edit of a file whose Azure DevOps table is missing or invalid is refused with that table's message", () => {
  const withoutTable = WITH_AZURE.replace(AZURE_TABLE_BODY, "")
  expect(() => editedConfig(withoutTable, { concurrency: 2 })).toThrow(
    "refusing to write settings that fail validation: factory.toml: source.kind 'azure' needs a [azure] table",
  )
  const unknownKey = WITH_AZURE.replace("project =", "organisation =")
  expect(() => editedConfig(unknownKey, { concurrency: 2 })).toThrow(
    "azure.organisation is not a setting; [azure] takes token_env, token_source, api_url, project, repository, reviewers",
  )
})

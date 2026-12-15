import { expect, test } from "bun:test"
import type { InitSettingsContext } from "../src/configInitDelivery.ts"
import { editedInitSettings } from "../src/configInitEdit.ts"

/** A settings file that already holds the GitHub service table. */
const GITHUB_TABLE = ["[github]", "token_env = 'TOKEN'", ""].join("\n")

const JIRA_QUERY = 'project = ABC AND labels = "makina"'

const JIRA_CLOUD = {
  source: "jira",
  approve: "manual",
  site: "https://example.atlassian.net",
  "email-env": "JIRA_EMAIL",
  "token-env": "JIRA_TOKEN",
  jql: JIRA_QUERY,
}

/** Concurrency the answers ask for, which the settings must read back. */
const TWO_TASKS = 2
/** Retries a settings file of the person's own sets, which an edit must keep. */
const OWN_RETRIES = 4

/** What editing refused with, or undefined when it was accepted. */
function refusal(
  answers: Record<string, string>,
  text = "",
  context: InitSettingsContext = {},
): string | undefined {
  try {
    editedInitSettings(text, answers, context)
  } catch (error) {
    return (error as Error).message
  }
  return undefined
}

test("a Jira source writes its service table and its source table beside the settings it finds", () => {
  const existing = `# my settings\nbase_branch = 'trunk'\n\n[caps]\ndeveloper_retries = ${OWN_RETRIES}\n`
  const { text, config } = editedInitSettings(existing, JIRA_CLOUD)
  expect(text).toStartWith("# my settings\nbase_branch = 'trunk'")
  expect(config.baseBranch).toBe("trunk")
  expect(config.developerRetries).toBe(OWN_RETRIES)
  expect(config.jira).toEqual({
    site: "https://example.atlassian.net",
    deployment: "cloud",
    emailEnv: "JIRA_EMAIL",
    tokenEnv: "JIRA_TOKEN",
  })
  expect(config.source).toEqual({ kind: "jira", approve: "manual", jql: JIRA_QUERY })
  expect(editedInitSettings(text, JIRA_CLOUD).text).toBe(text)
})

test("a GitHub source with a pull request delivery needs no second service table", () => {
  const { config } = editedInitSettings("", {
    source: "github",
    approve: "automatic",
    "token-env": "GITHUB_TOKEN",
    labels: "makina, ready",
    delivery: "pull_request",
    draft: "true",
    "land-strategy": "merge",
    concurrency: String(TWO_TASKS),
  })
  expect(config.landStrategy).toBe("merge")
  expect(config.concurrency).toBe(TWO_TASKS)
  expect(config.github?.tokenEnv).toBe("GITHUB_TOKEN")
  expect(config.gitlab).toBeUndefined()
  expect(config.source).toMatchObject({
    kind: "github",
    approve: "automatic",
    labels: ["makina", "ready"],
  })
  expect(config.delivery).toMatchObject({ kind: "pull_request", forge: "github", draft: true })
})

test("a Jira source delivering to GitLab writes the GitLab table from its own token variable", () => {
  const { config } = editedInitSettings("", {
    ...JIRA_CLOUD,
    delivery: "pull_request",
    forge: "gitlab",
    "forge-token-env": "GITLAB_TOKEN",
  })
  expect(config.gitlab?.tokenEnv).toBe("GITLAB_TOKEN")
  expect(config.delivery).toMatchObject({ kind: "pull_request", forge: "gitlab" })
})

test("the forge of a delivery comes from the remote's host when nothing names one", () => {
  const { config } = editedInitSettings(
    GITHUB_TABLE,
    { delivery: "pull_request" },
    { remoteForge: "github" },
  )
  expect(config.delivery).toMatchObject({ kind: "pull_request", forge: "github" })
})

test("plans-in-repo answers replace a tracker source, keep its service table and change nothing else", () => {
  const first = editedInitSettings(`[caps]\ndeveloper_retries = ${OWN_RETRIES}\n`, JIRA_CLOUD).text
  const { text, config } = editedInitSettings(first, { source: "plans", delivery: "local" })
  expect(config.source).toBeUndefined()
  expect(config.delivery).toBeUndefined()
  expect(config.jira?.tokenEnv).toBe("JIRA_TOKEN")
  expect(config.developerRetries).toBe(OWN_RETRIES)
  expect(text).toContain('kind = "plans"')
  expect(editedInitSettings("", { source: "plans" }).text).toBe("")
})

test("role models are set and removed through the answers", () => {
  const { text, config } = editedInitSettings("", {
    "architect-model": "opus#high",
    "reviewer-model": "sonnet",
  })
  expect(config.models).toEqual({ architect: "opus#high", reviewer: "sonnet" })
  const cleared = editedInitSettings(text, { "architect-model": "inherit" })
  expect(cleared.config.models).toEqual({ reviewer: "sonnet" })
})

test("an answer that is missing, misplaced or malformed is refused naming its flag", () => {
  const github = { source: "github", approve: "manual", "token-env": "T" }
  expect(refusal({ source: "github", approve: "manual" })).toContain("--token-env is needed")
  expect(refusal({ source: "github", "token-env": "T" })).toContain("--approve is needed")
  expect(refusal({ ...github, jql: "x" })).toContain("--jql does not apply to a github source")
  expect(refusal({ site: "https://x.example" })).toContain(
    "--site does not apply to a plans source",
  )
  expect(refusal({ source: "svn" })).toContain("--source must be")
  expect(refusal({ delivery: "pull_request" })).toContain("--forge")
  expect(refusal({ delivery: "pull_request", forge: "gitlab" })).toContain("--forge-token-env")
  expect(refusal({ delivery: "sneakernet" })).toContain("--delivery must be")
  expect(refusal({ ...github, delivery: "pull_request", draft: "maybe" })).toContain(
    "--draft must be",
  )
  expect(refusal({ ...github, delivery: "pull_request", "forge-token-env": "U" })).toContain(
    "--forge-token-env does not apply",
  )
  expect(refusal({ concurrency: "two" })).toContain("--concurrency must be a whole number")
  expect(refusal({ ...JIRA_CLOUD, site: "http://insecure.example" })).toContain("https")
  expect(refusal({ ...JIRA_CLOUD, "token-env": "not a variable" })).toContain(
    "jira.token_env must be the upper-case name of an environment variable",
  )
})

test("a table the file writes another way is refused rather than rewritten", () => {
  expect(refusal(JIRA_CLOUD, "jira = { site = 'https://a.example', token_env = 'T' }\n")).toContain(
    "[jira] table",
  )
})

test("self-hosted GitHub and GitLab delivery accepts --forge-api-url (or --api-url when unclaimed) and refuses conflicts", () => {
  const { config: githubDelivery } = editedInitSettings("", {
    ...JIRA_CLOUD,
    delivery: "pull_request",
    forge: "github",
    "forge-token-env": "GITHUB_TOKEN",
    "forge-api-url": "https://ghe.example.com/api/v3",
  })
  expect(githubDelivery.github?.apiUrl).toBe("https://ghe.example.com/api/v3")

  const { config: plansToGitlab } = editedInitSettings("", {
    source: "plans",
    delivery: "pull_request",
    forge: "gitlab",
    "forge-token-env": "GITLAB_TOKEN",
    "api-url": "https://gitlab.example.com/api/v4",
  })
  expect(plansToGitlab.gitlab?.apiUrl).toBe("https://gitlab.example.com/api/v4")

  expect(
    refusal({
      source: "github",
      approve: "manual",
      "token-env": "GITHUB_TOKEN",
      delivery: "pull_request",
      "forge-api-url": "https://ghe.example.com/api/v3",
    }),
  ).toContain("--forge-api-url does not apply")
  expect(
    refusal({
      source: "plans",
      delivery: "pull_request",
      forge: "azure",
      "forge-token-env": "AZURE_TOKEN",
      "forge-api-url": "https://dev.azure.com/org",
    }),
  ).toContain("--forge-api-url applies only to github or gitlab delivery")
})

test("editing [source] or a service table keeps trailing comment headers belonging to following tables or EOF", () => {
  const withComments = [
    "[source]",
    'kind = "plans"',
    "",
    "# Delivery settings",
    "[delivery]",
    'kind = "local"',
    "",
    "# Future notes",
    "",
  ].join("\n")
  const edited = editedInitSettings(withComments, {
    delivery: "pull_request",
    forge: "github",
    "forge-token-env": "GITHUB_TOKEN",
  }).text
  expect(edited).toContain("# Delivery settings\n[delivery]")
  expect(edited).toContain("# Future notes\n")
})

test("rejects --api-url without --forge-token-env for github delivery even when [github] exists in TOML", () => {
  const existing = [
    "[github]",
    'token_env = "GITHUB_TOKEN"',
    'api_url = "https://github.example.com/api/v3"',
    "",
  ].join("\n")
  expect(
    refusal(
      {
        source: "plans",
        delivery: "pull_request",
        forge: "github",
        "api-url": "https://other.example.com/api/v3",
      },
      existing,
    ),
  ).toContain("--forge-token-env is needed to deliver to github")
})

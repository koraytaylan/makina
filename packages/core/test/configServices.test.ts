import { expect, test } from "bun:test"
import { parsedLines, refusal } from "./configRefusal.ts"

const GITHUB = ["[github]", 'token_env = "GITHUB_TOKEN"']
const GITLAB = ["[gitlab]", 'token_env = "GITLAB_TOKEN"']
const AZURE = ["[azure]", 'token_env = "AZURE_DEVOPS_TOKEN"']
const JIRA_CLOUD = [
  "[jira]",
  'site = "https://example.atlassian.net"',
  'email_env = "JIRA_EMAIL"',
  'token_env = "JIRA_API_TOKEN"',
]
const JIRA_DATACENTER = [
  "[jira]",
  'site = "https://jira.example.com/"',
  'deployment = "datacenter"',
  'token_env = "JIRA_PAT"',
]
const NOT_A_VARIABLE =
  "must be the upper-case name of an environment variable, not the token itself"

test("a file with no service tables has none", () => {
  const config = parsedLines()
  expect(config.github).toBeUndefined()
  expect(config.gitlab).toBeUndefined()
  expect(config.azure).toBeUndefined()
  expect(config.jira).toBeUndefined()
})

test("[github] defaults its API URL and takes an optional API version and repository", () => {
  expect(parsedLines(...GITHUB).github).toEqual({
    tokenEnv: "GITHUB_TOKEN",
    apiUrl: "https://api.github.com",
  })
  const config = parsedLines(
    ...GITHUB,
    'api_url = "https://ghe.example.com/api/v3/"',
    'api_version = "2022-11-28"',
    'repository = "acme/widgets"',
  )
  expect(config.github).toEqual({
    tokenEnv: "GITHUB_TOKEN",
    apiUrl: "https://ghe.example.com/api/v3",
    apiVersion: "2022-11-28",
    repository: "acme/widgets",
  })
  expect(parsedLines(...GITHUB, 'api_version = "2026-03-10"').github?.apiVersion).toBe("2026-03-10")
})

test("[github] refuses an API version whose replies makina does not read", () => {
  for (const value of ['"2030-01-01"', '"latest"', '""', "20221128"]) {
    expect(refusal(...GITHUB, `api_version = ${value}`)).toBe(
      "factory.toml: github.api_version must be '2022-11-28' or '2026-03-10'",
    )
  }
})

test("[github] refuses a missing key and suggests a correction for a misspelt key", () => {
  expect(refusal("[github]")).toBe("factory.toml: github.token_env is required")
  expect(refusal(...GITHUB, 'tokn_env = "X"')).toBe(
    "factory.toml: github.tokn_env is not a setting; [github] takes token_env, token_source, api_url, api_version, repository. Did you mean 'token_env'?",
  )
  expect(refusal('github = "x"')).toBe("factory.toml: github must be a table")
})

test("a token_env that is not a variable name is refused without repeating it", () => {
  for (const value of ["ghp-abc.def", "ghp_abcDEF123", "has space", "1LEADING", ""]) {
    expect(refusal("[github]", `token_env = "${value}"`)).toBe(
      `factory.toml: github.token_env ${NOT_A_VARIABLE}`,
    )
  }
  expect(refusal("[github]", "token_env = 7")).toBe(
    `factory.toml: github.token_env ${NOT_A_VARIABLE}`,
  )
})

test("[github] refuses an API URL a token must not travel to, and a repository of another shape", () => {
  expect(refusal(...GITHUB, 'api_url = "http://ghe.example.com/api/v3"')).toContain(
    "github.api_url",
  )
  expect(refusal(...GITHUB, "api_url = 7")).toBe("factory.toml: github.api_url must be a URL")
  for (const repository of ["widgets", "a/b/c", "acme/", "/widgets", "ac me/widgets"]) {
    expect(refusal(...GITHUB, `repository = "${repository}"`)).toBe(
      "factory.toml: github.repository must be owner/name",
    )
  }
})

test("[github] accepts a loopback API over plain HTTP", () => {
  const config = parsedLines(...GITHUB, 'api_url = "http://127.0.0.1:8080/"')
  expect(config.github?.apiUrl).toBe("http://127.0.0.1:8080")
})

test("[gitlab] defaults its API URL and takes a project of two or more segments", () => {
  expect(parsedLines(...GITLAB).gitlab).toEqual({
    tokenEnv: "GITLAB_TOKEN",
    apiUrl: "https://gitlab.com/api/v4",
  })
  const config = parsedLines(
    ...GITLAB,
    'project = "group/subgroup/name"',
    'api_url = "https://git.example.com/api/v4/"',
  )
  expect(config.gitlab).toEqual({
    tokenEnv: "GITLAB_TOKEN",
    apiUrl: "https://git.example.com/api/v4",
    project: "group/subgroup/name",
  })
})

test("[gitlab] refuses what [github] refuses, with its own keys and project shape", () => {
  expect(refusal("[gitlab]")).toBe("factory.toml: gitlab.token_env is required")
  expect(refusal(...GITLAB, 'repository = "a/b"')).toBe(
    "factory.toml: gitlab.repository is not a setting; [gitlab] takes token_env, token_source, api_url, project",
  )
  expect(refusal("[gitlab]", 'token_env = "glpat-x"')).toBe(
    `factory.toml: gitlab.token_env ${NOT_A_VARIABLE}`,
  )
  expect(refusal(...GITLAB, 'api_url = "http://git.example.com/api/v4"')).toContain(
    "gitlab.api_url",
  )
  for (const project of ["name", "a//b", "a/", "a /b"]) {
    expect(refusal(...GITLAB, `project = "${project}"`)).toBe(
      "factory.toml: gitlab.project must be a path of two or more names, such as group/name",
    )
  }
})

test("[jira] on Cloud needs the email variable and defaults to Cloud", () => {
  expect(parsedLines(...JIRA_CLOUD).jira).toEqual({
    site: "https://example.atlassian.net",
    deployment: "cloud",
    emailEnv: "JIRA_EMAIL",
    tokenEnv: "JIRA_API_TOKEN",
  })
  expect(refusal("[jira]", 'site = "https://jira.example.com"', 'token_env = "T"')).toBe(
    "factory.toml: jira.email_env is required when jira.deployment is 'cloud', which it is when not set; a Jira Data Center site, which you host yourself, takes jira.deployment = 'datacenter' and its personal access token alone",
  )
  const named = ["[jira]", 'site = "https://example.atlassian.net"', 'deployment = "cloud"']
  expect(refusal(...named, 'token_env = "T"')).toBe(
    "factory.toml: jira.email_env is required when jira.deployment is 'cloud'",
  )
})

test("[jira] on Data Center takes no email variable and stores its site without a trailing slash", () => {
  expect(parsedLines(...JIRA_DATACENTER).jira).toEqual({
    site: "https://jira.example.com",
    deployment: "datacenter",
    tokenEnv: "JIRA_PAT",
  })
  expect(refusal(...JIRA_DATACENTER, 'email_env = "E"')).toBe(
    "factory.toml: jira.email_env is not used when jira.deployment is 'datacenter'; remove it",
  )
})

test("[jira] refuses a missing site or token, a bad deployment and unknown keys", () => {
  expect(refusal("[jira]", 'token_env = "T"', 'email_env = "E"')).toBe(
    "factory.toml: jira.site is required",
  )
  expect(refusal("[jira]", 'site = "https://example.atlassian.net"', 'email_env = "E"')).toBe(
    "factory.toml: jira.token_env is required",
  )
  expect(refusal(...JIRA_CLOUD, 'deployment = "server"')).toBe(
    "factory.toml: jira.deployment must be 'cloud' or 'datacenter'",
  )
  expect(refusal(...JIRA_CLOUD, 'project = "ABC"')).toBe(
    "factory.toml: jira.project is not a setting; [jira] takes site, deployment, email_env, token_env, token_source",
  )
})

test("[jira] refuses a site over plain HTTP and a variable that is not a name", () => {
  expect(
    refusal("[jira]", 'site = "http://example.com"', 'email_env = "E"', 'token_env = "T"'),
  ).toContain("jira.site")
  expect(
    refusal("[jira]", 'site = "https://x.example.com"', 'email_env = "E"', 'token_env = "a b"'),
  ).toBe(`factory.toml: jira.token_env ${NOT_A_VARIABLE}`)
  expect(
    refusal(
      "[jira]",
      'site = "https://x.example.com"',
      'email_env = "me@example.com"',
      'token_env = "T"',
    ),
  ).toBe(
    "factory.toml: jira.email_env must be the upper-case name of an environment variable, not the address itself",
  )
})

test("[azure] needs only its token variable and trusts nobody until reviewers are named", () => {
  expect(parsedLines(...AZURE).azure).toEqual({ tokenEnv: "AZURE_DEVOPS_TOKEN", reviewers: [] })
})

test("[azure] takes a collection address, a project, a repository and reviewers", () => {
  const config = parsedLines(
    ...AZURE,
    'api_url = "https://tfs.example.com/tfs/DefaultCollection/"',
    'project = "Web Shop"',
    'repository = "site"',
    'reviewers = ["ada@example.com", "grace@example.com", "ada@example.com"]',
  )
  expect(config.azure).toEqual({
    tokenEnv: "AZURE_DEVOPS_TOKEN",
    apiUrl: "https://tfs.example.com/tfs/DefaultCollection",
    project: "Web Shop",
    repository: "site",
    reviewers: ["ada@example.com", "grace@example.com"],
  })
})

test("[azure] refuses a missing or misspelt key, naming the keys the table takes", () => {
  expect(refusal("[azure]")).toBe("factory.toml: azure.token_env is required")
  expect(refusal(...AZURE, 'organization = "contoso"')).toBe(
    "factory.toml: azure.organization is not a setting; [azure] takes token_env, token_source, api_url, project, repository, reviewers",
  )
  expect(refusal('azure = "x"')).toBe("factory.toml: azure must be a table")
})

test("[azure] refuses a token pasted in place of its variable's name, without repeating it", () => {
  const message = refusal("[azure]", 'token_env = "pat-secret"')
  expect(message).toBe(`factory.toml: azure.token_env ${NOT_A_VARIABLE}`)
  expect(message).not.toContain("pat-secret")
})

test("[azure] refuses an address that would carry the token in clear text or with credentials", () => {
  expect(refusal(...AZURE, 'api_url = "http://tfs.example.com/tfs/c"')).toContain("azure.api_url")
  expect(refusal(...AZURE, 'api_url = "https://user:pw@dev.azure.com/contoso"')).toContain(
    "azure.api_url",
  )
})

test("[azure] refuses a project or repository that is not one name", () => {
  for (const key of ["project", "repository"]) {
    const message = `factory.toml: azure.${key} must be one name, without a slash or surrounding spaces`
    expect(refusal(...AZURE, `${key} = "a/b"`)).toBe(message)
    expect(refusal(...AZURE, `${key} = " a"`)).toBe(message)
    expect(refusal(...AZURE, `${key} = ""`)).toBe(
      `factory.toml: azure.${key} must be non-empty text`,
    )
    expect(refusal(...AZURE, `${key} = 4`)).toBe(
      `factory.toml: azure.${key} must be non-empty text`,
    )
  }
})

test("[azure] refuses reviewers that are not a short list of names", () => {
  expect(refusal(...AZURE, 'reviewers = "ada@example.com"')).toBe(
    "factory.toml: azure.reviewers must be a list of at most 50 sign-in names",
  )
  const tooMany = Array.from({ length: 51 }, (_, index) => `"user${index}@example.com"`).join(", ")
  expect(refusal(...AZURE, `reviewers = [${tooMany}]`)).toBe(
    "factory.toml: azure.reviewers must be a list of at most 50 sign-in names",
  )
  expect(refusal(...AZURE, 'reviewers = [""]')).toBe(
    "factory.toml: azure.reviewers must be non-empty text",
  )
  expect(refusal(...AZURE, "reviewers = [4]")).toBe(
    "factory.toml: azure.reviewers must be non-empty text",
  )
})

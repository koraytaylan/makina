/** The settings files a rerun of `/makina-init` is tested on: each a shape the settings may have, with the comments a rerun must keep. */

/** A Jira source delivered as a GitHub request, with a comment, a state name and an API version a rerun must keep. */
export const JIRA_AND_GITHUB = [
  'base_branch = "main"',
  "concurrency = 2",
  "",
  "[jira]",
  'site = "https://example.atlassian.net" # the company site',
  'email_env = "JIRA_EMAIL"',
  'token_env = "JIRA_API_TOKEN"',
  "",
  "[github]",
  'token_env = "GITHUB_TOKEN"',
  'api_version = "2022-11-28"',
  "",
  "[source]",
  'kind = "jira"',
  'approve = "manual"',
  'jql = "project = ABC"',
  'started = "In Progress"',
  "",
  "[delivery]",
  'kind = "pull_request"',
  'forge = "github"',
  "draft = true",
  "",
].join("\n")

/** An Azure DevOps source delivered to the same Azure DevOps, whose one table both fill. */
export const AZURE_BOTH = [
  "[azure]",
  'token_env = "AZURE_DEVOPS_TOKEN"',
  'api_url = "https://dev.azure.com/acme"',
  'project = "Widgets"',
  'repository = "widgets"',
  'reviewers = ["ada@example.com"]',
  "",
  "[source]",
  'kind = "azure"',
  'approve = "automatic"',
  'labels = ["makina"]',
  'title = "Fix"',
  "",
  "[delivery]",
  'kind = "pull_request"',
  'forge = "azure"',
  "",
].join("\n")

/** A GitHub issue source with a title condition no answer states, and a self-hosted address. */
export const GITHUB_ISSUES = [
  "[github]",
  'token_env = "GITHUB_TOKEN"',
  'api_url = "https://github.example.com/api/v3"',
  'api_version = "2022-11-28"',
  "",
  "[source]",
  'kind = "github"',
  'approve = "manual"',
  'labels = ["makina"]',
  'title = "Fix"',
  "",
].join("\n")

/** Plans kept in the repository, filtered by a title, with a comment in the table. */
export const PLANS_TITLE = [
  "concurrency = 2",
  "",
  "[source]",
  "# only the fixes",
  'kind = "plans"',
  'title = "Fix"',
  "",
].join("\n")

/** A GitHub source that reads another repository's issues, by an assignee. */
export const GITHUB_REPOSITORY = [
  "[github]",
  'token_env = "GITHUB_TOKEN"',
  'repository = "o/issues"',
  'api_version = "2022-11-28"',
  "",
  "[source]",
  'kind = "github"',
  'approve = "manual"',
  'labels = ["makina"]',
  'assignee = "ada"',
  "",
].join("\n")

/** A GitLab source that reads another project's issues. */
export const GITLAB_PROJECT = [
  "[gitlab]",
  'token_env = "GITLAB_TOKEN"',
  'project = "group/issues"',
  "",
  "[source]",
  'kind = "gitlab"',
  'approve = "manual"',
  'labels = ["makina"]',
  "",
].join("\n")

/** A GitHub source delivered to an Azure DevOps Server a company hosts. */
export const GITHUB_TO_AZURE_SERVER = [
  "[github]",
  'token_env = "GITHUB_TOKEN"',
  "",
  "[azure]",
  'token_env = "AZURE_DEVOPS_TOKEN"',
  'api_url = "https://azure.company.example/tfs/Collection" # the server',
  'project = "Widgets"',
  'repository = "widgets"',
  'reviewers = ["ada@example.com"]',
  "",
  "[source]",
  'kind = "github"',
  'approve = "manual"',
  'labels = ["makina"]',
  "",
  "[delivery]",
  'kind = "pull_request"',
  'forge = "azure"',
  "",
].join("\n")

/** Two forge tables and a delivery that names no forge, which the remote's host then names. */
export const UNNAMED_FORGE = [
  "[github]",
  'token_env = "GITHUB_TOKEN"',
  "",
  "[gitlab]",
  'token_env = "GITLAB_TOKEN"',
  "",
  "[delivery]",
  'kind = "pull_request"',
  "draft = true # until reviewed",
  "",
].join("\n")

/** A GitHub source with no label, by an assignee, signed in with the gh login. */
export const GITHUB_NO_LABEL = [
  "[github]",
  'token_source = "gh"',
  "",
  "[source]",
  'kind = "github"',
  'approve = "automatic"',
  "labels = []",
  'assignee = "ada"',
  "",
].join("\n")

/** A Jira Data Center source with both state names, and a local delivery written as a table. */
export const JIRA_DATACENTER = [
  'land_strategy = "merge"',
  "",
  "[jira]",
  'site = "https://jira.example.com"',
  'deployment = "datacenter"',
  'token_env = "JIRA_TOKEN"',
  "",
  "[source]",
  'kind = "jira"',
  'approve = "automatic"',
  'jql = "project = ABC"',
  'started = "In Progress"',
  'done = "Done"',
  "",
  "[delivery]",
  'kind = "local"',
  "",
  "[models]",
  'architect = "opus"',
  "",
].join("\n")

/** Plans delivered as GitLab merge requests from another remote, with the token in the keychain. */
export const PLANS_TO_GITLAB = [
  "[gitlab]",
  'token_source = "keychain"',
  'api_url = "https://gitlab.example.com/api/v4"',
  "",
  "[delivery]",
  'kind = "pull_request"',
  'forge = "gitlab"',
  'remote = "upstream"',
  "draft = false",
  "",
].join("\n")

/** Plans delivered as GitHub pull requests from another remote as drafts, with a GitLab table beside it. */
export const PLANS_TO_GITHUB_DRAFTS = [
  "[github]",
  'token_env = "GITHUB_TOKEN"',
  "",
  "[gitlab]",
  'token_env = "GITLAB_TOKEN"',
  "",
  "[delivery]",
  'kind = "pull_request"',
  'forge = "github"',
  'remote = "upstream"',
  "draft = true",
  "",
].join("\n")

/** Plans delivered to Azure DevOps, whose table holds the location and reviewers. */
export const PLANS_TO_AZURE = [
  "# delivered to the company's collection",
  "[azure]",
  'token_env = "AZURE_DEVOPS_TOKEN"',
  'api_url = "https://dev.azure.com/acme"',
  'project = "Widgets"',
  'repository = "widgets"',
  'reviewers = ["ada@example.com", "grace@example.com"]',
  "",
  "[delivery]",
  'kind = "pull_request"',
  'forge = "azure"',
  "",
].join("\n")

/** An Azure Boards source on the hosted service with its iteration and states, landed locally. */
export const AZURE_SOURCE = [
  "[azure]",
  'token_source = "keychain"',
  'api_url = "https://dev.azure.com/acme"',
  'project = "Widgets"',
  "",
  "[source]",
  'kind = "azure"',
  'approve = "manual"',
  'labels = ["makina", "ready"]',
  'milestone = "Widgets\\\\Sprint 1"',
  'started = "Active"',
  'done = "Closed"',
  "",
].join("\n")

/** Plans whose source is an inline table, which the file may hold and a rerun must read as it is. */
export const INLINE_PLANS = ['source = { kind = "plans", title = "Fix" }', ""].join("\n")

/** A GitHub source and its delivery on a GitHub Enterprise Server. */
export const GITHUB_SERVER_BOTH = [
  "[github]",
  'token_env = "GITHUB_TOKEN"',
  'api_url = "https://ghe.example.com/api/v3"',
  "",
  "[source]",
  'kind = "github"',
  'approve = "manual"',
  'labels = ["makina"]',
  "",
  "[delivery]",
  'kind = "pull_request"',
  'forge = "github"',
  "",
].join("\n")

/** A GitLab source of another project and its delivery to the same GitLab. */
export const GITLAB_BOTH = [
  GITLAB_PROJECT,
  "[delivery]",
  'kind = "pull_request"',
  'forge = "gitlab"',
  "",
].join("\n")

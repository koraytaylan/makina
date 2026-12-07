import { expect, test } from "bun:test"
import { parsedLines, refusal } from "./configRefusal.ts"

const GITHUB = ["[github]", 'token_env = "GITHUB_TOKEN"']
const GITLAB = ["[gitlab]", 'token_env = "GITLAB_TOKEN"']
const AZURE = ["[azure]", 'token_env = "AZURE_DEVOPS_TOKEN"']
const PULL_REQUEST = ["[delivery]", 'kind = "pull_request"']
const MIN_POLL_SECONDS = 15
const MAX_POLL_SECONDS = 3600
const DEFAULT_POLL_SECONDS = 60
const DEFAULT_REVIEW_ROUNDS = 5
const CONFIGURED_POLL_SECONDS = 90
const CONFIGURED_REVIEW_ROUNDS = 8

test("no [delivery] and kind local both leave delivery absent", () => {
  expect(parsedLines().delivery).toBeUndefined()
  expect(parsedLines("[delivery]", 'kind = "local"').delivery).toBeUndefined()
})

test("[delivery] kind local takes no other key", () => {
  expect(refusal("[delivery]", 'kind = "local"', 'remote = "origin"')).toBe(
    'factory.toml: delivery.remote is not a setting; [delivery] with kind = "local" takes kind',
  )
})

test("[delivery] needs a kind it knows", () => {
  const kindRefusal = "factory.toml: delivery.kind must be 'local' or 'pull_request'"
  expect(refusal("[delivery]")).toBe(kindRefusal)
  expect(refusal("[delivery]", 'kind = "merge_request"')).toBe(kindRefusal)
  expect(refusal('delivery = "local"')).toBe("factory.toml: delivery must be a table")
})

test("a pull request reads its forge from the remote when a forge table exists", () => {
  for (const table of [GITHUB, GITLAB, AZURE]) {
    expect(parsedLines(...table, ...PULL_REQUEST).delivery).toEqual({
      kind: "pull_request",
      remote: "origin",
      draft: false,
    })
  }
})

test("a pull request takes a forge, a remote and a draft flag", () => {
  const config = parsedLines(
    ...GITLAB,
    ...PULL_REQUEST,
    'forge = "gitlab"',
    'remote = "upstream"',
    "draft = true",
  )
  expect(config.delivery).toEqual({
    kind: "pull_request",
    forge: "gitlab",
    remote: "upstream",
    draft: true,
  })
})

test("a pull request refuses a missing forge table", () => {
  expect(refusal(...PULL_REQUEST)).toBe(
    "factory.toml: delivery.kind 'pull_request' without delivery.forge needs a [github], [gitlab] or [azure] table, because the forge is then read from the remote's host",
  )
  expect(refusal(...GITLAB, ...PULL_REQUEST, 'forge = "github"')).toBe(
    "factory.toml: delivery.forge 'github' needs a [github] table",
  )
  expect(refusal(...GITHUB, ...PULL_REQUEST, 'forge = "gitlab"')).toBe(
    "factory.toml: delivery.forge 'gitlab' needs a [gitlab] table",
  )
  expect(refusal(...GITHUB, ...PULL_REQUEST, 'forge = "azure"')).toBe(
    "factory.toml: delivery.forge 'azure' needs a [azure] table",
  )
})

test("a pull request refuses a bad forge, remote or draft, and unknown keys", () => {
  const head = [...GITHUB, ...PULL_REQUEST]
  expect(refusal(...head, 'forge = "bitbucket"')).toBe(
    "factory.toml: delivery.forge must be 'github', 'gitlab' or 'azure'",
  )
  const remoteRefusal =
    "factory.toml: delivery.remote must be a Git remote name without whitespace that does not start with '-'"
  for (const remote of ["", "my remote", "--upload-pack=x", "-o"]) {
    expect(refusal(...head, `remote = "${remote}"`)).toBe(remoteRefusal)
  }
  expect(refusal(...head, "remote = 4")).toBe(remoteRefusal)
  expect(refusal(...head, 'draft = "yes"')).toBe("factory.toml: delivery.draft must be a boolean")
  expect(refusal(...head, 'base = "main"')).toBe(
    'factory.toml: delivery.base is not a setting; [delivery] with kind = "pull_request" takes kind, forge, remote, draft',
  )
})

test("[watch] polls every minute by default and takes 15 to 3600 seconds", () => {
  expect(parsedLines().watchPollSeconds).toBe(DEFAULT_POLL_SECONDS)
  expect(parsedLines("[watch]").watchPollSeconds).toBe(DEFAULT_POLL_SECONDS)
  expect(parsedLines("[watch]", `poll_seconds = ${CONFIGURED_POLL_SECONDS}`).watchPollSeconds).toBe(
    CONFIGURED_POLL_SECONDS,
  )
  for (const seconds of [MIN_POLL_SECONDS, MAX_POLL_SECONDS]) {
    expect(parsedLines("[watch]", `poll_seconds = ${seconds}`).watchPollSeconds).toBe(seconds)
  }
})

test("[watch] refuses an interval out of bounds, a non-integer, unknown keys and a non-table", () => {
  const bounds = "factory.toml: watch.poll_seconds must be an integer from 15 to 3600"
  for (const value of ["14", "3601", "0", "-1", "60.5", '"60"', "true"]) {
    expect(refusal("[watch]", `poll_seconds = ${value}`)).toBe(bounds)
  }
  expect(refusal("[watch]", "interval = 60")).toBe(
    "factory.toml: watch.interval is not a setting; [watch] takes poll_seconds",
  )
  expect(refusal("watch = 60")).toBe("factory.toml: watch must be a table")
})

test("review_rounds is a cap of at least one that defaults to five", () => {
  expect(parsedLines().reviewRounds).toBe(DEFAULT_REVIEW_ROUNDS)
  expect(parsedLines("[caps]", `review_rounds = ${CONFIGURED_REVIEW_ROUNDS}`).reviewRounds).toBe(
    CONFIGURED_REVIEW_ROUNDS,
  )
  expect(refusal("[caps]", "review_rounds = 0")).toBe(
    "factory.toml: caps.review_rounds must be an integer >= 1",
  )
})

import { expect, test } from "bun:test"
import { forgeOfHost, parseRemoteUrl, redactUrlCredentials } from "../src/remoteRepository.ts"
import { URL_CREDENTIALS } from "./gitRemoteFixtures.ts"

test.each([
  ["https://github.com/owner/name.git", "github.com", "owner/name"],
  ["https://github.com/owner/name", "github.com", "owner/name"],
  ["https://user@github.com/owner/name.git", "github.com", "owner/name"],
  [`https://${URL_CREDENTIALS}@github.com/owner/name.git`, "github.com", "owner/name"],
  ["http://git.example.com/owner/name.git", "git.example.com", "owner/name"],
  ["ssh://git@github.com/owner/name.git", "github.com", "owner/name"],
  ["ssh://git@gitlab.example.com:2222/owner/name.git", "gitlab.example.com", "owner/name"],
  ["git@github.com:owner/name.git", "github.com", "owner/name"],
  ["github.com:owner/name", "github.com", "owner/name"],
  ["git://github.com/owner/name.git", "github.com", "owner/name"],
  ["https://gitlab.com/group/sub/name.git", "gitlab.com", "group/sub/name"],
  ["git@gitlab.com:group/sub/name.git", "gitlab.com", "group/sub/name"],
  ["https://github.com/owner/name/", "github.com", "owner/name"],
  ["https://github.com/owner/name.git/", "github.com", "owner/name"],
  ["https://GitHub.COM/owner/name.git", "github.com", "owner/name"],
  ["ssh://git@GITLAB.com/Group/Name.git", "gitlab.com", "Group/Name"],
  ["GIT@GitHub.com:owner/name.git", "github.com", "owner/name"],
])("%p names a hosted repository", (url, host, path) => {
  expect(parseRemoteUrl(url)).toEqual({ host, path })
})

test.each([
  [""],
  ["/srv/git/owner/name.git"],
  ["./owner/name.git"],
  ["../remote.git"],
  ["owner/name"],
  ["file:///srv/git/owner/name.git"],
  ["https://github.com/name.git"],
  ["https://github.com/"],
  ["git@github.com:name.git"],
  ["https://github.com/owner/../name"],
  ["ftp://example.com/owner/name.git"],
])("%p names no hosted repository", (url) => {
  expect(parseRemoteUrl(url)).toBeUndefined()
})

test("only github.com and gitlab.com are known forges, in any case", () => {
  expect(forgeOfHost("github.com")).toBe("github")
  expect(forgeOfHost("GitLab.com")).toBe("gitlab")
  expect(forgeOfHost("git.example.com")).toBeUndefined()
  expect(forgeOfHost("github.com.example.com")).toBeUndefined()
})

test("a URL's user, password, query and fragment are redacted from text", () => {
  expect(
    redactUrlCredentials(
      `fatal: unable to access 'https://${URL_CREDENTIALS}@host/owner/name.git?token=x#frag': denied`,
    ),
  ).toBe("fatal: unable to access 'https://***@host/owner/name.git': denied")
  expect(redactUrlCredentials("ssh://git@host:22/a/b and https://host/a/b")).toBe(
    "ssh://***@host:22/a/b and https://host/a/b",
  )
  expect(redactUrlCredentials("no URL here")).toBe("no URL here")
})

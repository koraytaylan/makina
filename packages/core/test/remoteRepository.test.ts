import { expect, test } from "bun:test"
import {
  azureLocation,
  forgeOfHost,
  parseRemoteUrl,
  redactUrlCredentials,
} from "../src/remoteRepository.ts"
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

test("only github.com, gitlab.com and Azure DevOps' hosts are known forges, in any case", () => {
  expect(forgeOfHost("github.com")).toBe("github")
  expect(forgeOfHost("GitLab.com")).toBe("gitlab")
  expect(forgeOfHost("Dev.Azure.com")).toBe("azure")
  expect(forgeOfHost("ssh.dev.azure.com")).toBe("azure")
  expect(forgeOfHost("contoso.visualstudio.com")).toBe("azure")
  expect(forgeOfHost("vs-ssh.visualstudio.com")).toBe("azure")
  expect(forgeOfHost("git.example.com")).toBeUndefined()
  expect(forgeOfHost("github.com.example.com")).toBeUndefined()
  expect(forgeOfHost("dev.azure.com.example.com")).toBeUndefined()
  expect(forgeOfHost("visualstudio.com")).toBeUndefined()
  expect(forgeOfHost("notvisualstudio.com")).toBeUndefined()
})

const CONTOSO = "https://dev.azure.com/contoso"

/** The Azure DevOps location a remote URL names, or undefined when it names none. */
function locationOf(url: string): ReturnType<typeof azureLocation> {
  const remote = parseRemoteUrl(url)
  if (remote === undefined) {
    return undefined
  }
  return azureLocation(remote)
}

test.each([
  ["https://dev.azure.com/contoso/Web/_git/site", CONTOSO, "Web", "site"],
  ["https://contoso@dev.azure.com/contoso/Web/_git/site", CONTOSO, "Web", "site"],
  ["https://dev.azure.com/contoso/My%20Project/_git/the%20site", CONTOSO, "My Project", "the site"],
  ["git@ssh.dev.azure.com:v3/contoso/Web/site", CONTOSO, "Web", "site"],
  ["ssh://git@ssh.dev.azure.com/v3/contoso/Web/site", CONTOSO, "Web", "site"],
  ["git@vs-ssh.visualstudio.com:v3/contoso/Web/site", CONTOSO, "Web", "site"],
  [
    "https://contoso.visualstudio.com/Web/_git/site",
    "https://contoso.visualstudio.com",
    "Web",
    "site",
  ],
])("%p is the Azure DevOps repository %p / %p / %p", (url, apiUrl, project, repository) => {
  expect(locationOf(url)).toEqual({ apiUrl, project, repository })
})

test.each([
  ["https://dev.azure.com/contoso/Web/site"],
  ["https://dev.azure.com/contoso/_git/site"],
  ["https://dev.azure.com/contoso/Web/_git/site/extra"],
  ["https://dev.azure.com/contoso/Web/_git/%E0%A4%A"],
  ["git@ssh.dev.azure.com:v2/contoso/Web/site"],
  ["git@ssh.dev.azure.com:v3/contoso/Web"],
  ["https://contoso.visualstudio.com/DefaultCollection/Web/_git/site"],
  ["https://tfs.example.com/tfs/Collection/Web/_git/site"],
  ["https://github.com/owner/name"],
])("%p names no Azure DevOps Services location", (url) => {
  expect(locationOf(url)).toBeUndefined()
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

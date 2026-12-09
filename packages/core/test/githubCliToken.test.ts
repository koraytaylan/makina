import { expect, test } from "bun:test"
import { GH_CONFIG_DIR_KEY, PATH_KEY } from "../src/externalKeys.ts"
import { githubCliToken } from "../src/githubCliToken.ts"
import { type ProgramRun, runProgram } from "../src/runProgram.ts"
import { rejectionOf } from "./httpServer.ts"
import { programStub } from "./programStub.ts"

const githubStub = (body: string): Promise<string> => programStub("gh", body)

const PUBLIC_API = "https://api.github.com"
const SERVER_API = "https://ghe.example.com/api/v3"
const LEAKED_VARIABLE = "MAKINA_TEST_LEAK"
const NO_LOGIN_PATH = { loginPath: () => Promise.resolve(""), run: runProgram }

async function refusalOf(work: Promise<unknown>): Promise<string> {
  return ((await rejectionOf(work, "gh token")) as Error).message
}

test("githubCliToken asks gh for the host github.com's API is served from, and trims the answer", async () => {
  const directory = await githubStub(
    '[ "$1 $2 $3" = "auth token --hostname" ] && echo "  token-for-$4  "',
  )
  expect(await githubCliToken(PUBLIC_API, { [PATH_KEY]: directory }, NO_LOGIN_PATH)).toBe(
    "token-for-github.com",
  )
})

test("githubCliToken asks gh for the host of a server a company hosts, whatever path its API is under", async () => {
  const directory = await githubStub('echo "token-for-$4"')
  expect(await githubCliToken(SERVER_API, { [PATH_KEY]: directory }, NO_LOGIN_PATH)).toBe(
    "token-for-ghe.example.com",
  )
})

test("githubCliToken asks gh for a GitHub Enterprise Cloud host, not the api. host its API is served from", async () => {
  const directory = await githubStub('echo "token-for-$4"')
  const environment = { [PATH_KEY]: directory }
  expect(await githubCliToken("https://api.acme.ghe.com", environment, NO_LOGIN_PATH)).toBe(
    "token-for-acme.ghe.com",
  )
  expect(await githubCliToken("https://api.corp.example/api/v3", environment, NO_LOGIN_PATH)).toBe(
    "token-for-api.corp.example",
  )
})

test("githubCliToken gives gh the variables it reads to find its login and none of the host's others", async () => {
  const directory = await githubStub(`echo "dir=\${GH_CONFIG_DIR}:leak=\${${LEAKED_VARIABLE}}"`)
  const environment = {
    [PATH_KEY]: directory,
    [GH_CONFIG_DIR_KEY]: "/config",
    [LEAKED_VARIABLE]: "secret",
  }
  expect(await githubCliToken(PUBLIC_API, environment, NO_LOGIN_PATH)).toBe("dir=/config:leak=")
})

test("githubCliToken looks for gh on the login shell's PATH when the host's has none", async () => {
  const directory = await githubStub('echo "token-for-$4"')
  const ports = { loginPath: () => Promise.resolve(directory), run: runProgram }
  expect(await githubCliToken(PUBLIC_API, { [PATH_KEY]: "" }, ports)).toBe("token-for-github.com")
})

test("githubCliToken refuses, naming the setting, when no gh is on either PATH", async () => {
  expect(await refusalOf(githubCliToken(PUBLIC_API, { [PATH_KEY]: "" }, NO_LOGIN_PATH))).toBe(
    "refused: github.token_source names the gh command line, but no gh is on the PATH the host starts with; install gh or set github.token_env instead",
  )
})

test("githubCliToken refuses a gh that holds no login for the host, without quoting what gh said", async () => {
  const directory = await githubStub('echo "ghp_leaky" >&2; echo "ghp_leaky"; exit 1')
  const message = await refusalOf(
    githubCliToken(SERVER_API, { [PATH_KEY]: directory }, NO_LOGIN_PATH),
  )
  expect(message).toBe(
    "refused: gh holds no login for ghe.example.com; run gh auth login --hostname ghe.example.com in a terminal, then try again",
  )
  expect(message).not.toContain("ghp_leaky")
})

test("githubCliToken refuses an empty answer as no login", async () => {
  const directory = await githubStub("echo '   '")
  expect(
    await refusalOf(githubCliToken(PUBLIC_API, { [PATH_KEY]: directory }, NO_LOGIN_PATH)),
  ).toContain("gh holds no login for github.com")
})

test("githubCliToken refuses an answer with a line break or control character without quoting it", async () => {
  const directory = await githubStub("printf 'ghp_first\\nsecond'")
  const message = await refusalOf(
    githubCliToken(PUBLIC_API, { [PATH_KEY]: directory }, NO_LOGIN_PATH),
  )
  expect(message).toBe(
    "refused: gh answered with something that is not a token for github.com; log in to it again",
  )
  expect(message).not.toContain("ghp_first")
})

test("githubCliToken refuses when gh cannot be run to an answer, naming why", async () => {
  const directory = await githubStub("exit 0")
  const failed: ProgramRun = { ended: "failed", reason: "gh gave no answer within 10000 ms" }
  const ports = { loginPath: () => Promise.resolve(""), run: () => Promise.resolve(failed) }
  expect(await refusalOf(githubCliToken(PUBLIC_API, { [PATH_KEY]: directory }, ports))).toBe(
    "refused: gh gave no token for github.com: gh gave no answer within 10000 ms",
  )
})

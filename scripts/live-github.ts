/**
 * A live check of the built-in GitHub work source and forge against a real repository made for it
 * and deleted afterwards. Not part of `bun run test`: it needs the network and a token. It creates
 * issues, a label, a branch and a pull request in that repository, and merges the request.
 *   bun scripts/live-github.ts <clone> <account>
 * `<clone>` is a local clone of the throwaway repository whose `origin` may push, on the branch
 * that is its base; `<account>` is the account the token belongs to. The token is read from the
 * variable `MAKINA_LIVE_GITHUB_TOKEN` and is never printed.
 */
import process from "node:process"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { githubApi } from "@makina/core/githubApi.ts"
import { remoteFetchUrl } from "@makina/core/gitRemote.ts"
import { hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { parseRemoteUrl } from "@makina/core/remoteRepository.ts"
import { deliveryRound } from "./live-github/delivery.ts"
import { type LiveCheck, liveConfig, REMOTE, TOKEN_VARIABLE } from "./live-github/liveCheck.ts"
import { intakeRound } from "./live-github/source.ts"

const USAGE = `usage: ${TOKEN_VARIABLE}=<token> bun scripts/live-github.ts <clone> <account>`

/** The `owner/name` the clone's remote names. */
async function remoteRepository(clone: string): Promise<string> {
  const named = parseRemoteUrl(await remoteFetchUrl(clone, REMOTE))
  if (named === undefined) {
    throw new Error(`the remote ${REMOTE} of ${clone} names no hosted repository`)
  }
  return named.path
}

/** Run both rounds against the repository `root` is a clone of, and answer each check that held. */
async function run(checked: { root: string; account: string }): Promise<readonly string[]> {
  const { root, account } = checked
  const token = hostEnvironment()[TOKEN_VARIABLE] ?? ""
  if (token === "") {
    throw new Error(`${TOKEN_VARIABLE} is not set`)
  }
  const config = liveConfig(account)
  const connection = {
    apiUrl: config.github?.apiUrl ?? "",
    repository: await remoteRepository(root),
    token,
  }
  const held: string[] = []
  const live: LiveCheck = {
    root,
    account,
    config,
    api: githubApi(connection),
    environment: { [TOKEN_VARIABLE]: token },
    check: (holds, what, found = "") => {
      if (!holds) {
        throw new Error(`check failed: ${what}${found}`)
      }
      held.push(what)
    },
  }
  await intakeRound(live)
  await deliveryRound(live)
  return held
}

const [cloneArgument, accountArgument] = process.argv.slice(2)
if (cloneArgument === undefined || accountArgument === undefined) {
  process.stderr.write(`${USAGE}\n`)
  process.exitCode = 1
} else {
  try {
    const held = await run({ root: cloneArgument, account: accountArgument })
    process.stdout.write(`${held.map((what) => `ok  ${what}`).join("\n")}\n`)
    process.stdout.write(`${held.length} checks held against the live service.\n`)
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`)
    process.exitCode = 1
  }
}

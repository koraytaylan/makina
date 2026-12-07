/**
 * A GitHub token read from the login of the `gh` command line, for a `[github]` table whose
 * `token_source` is `gh`. The host runs `gh auth token` for the host its API is served from, as a
 * system program (no shell, a deadline and a byte bound, an environment of the few variables `gh`
 * reads), and keeps the answer in memory only: it is never written to a file, a record or a log, and
 * no message quotes it. `gh` is looked up on the host's `PATH` and then on the login shell's, the
 * way a gate's commands are.
 */
import { asRefusal } from "./errorMessage.ts"
import { PUBLIC_API_HOST, PUBLIC_HOST } from "./githubApi.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"
import {
  credentialProgramOptions,
  DEFAULT_PROGRAM_PORTS,
  findHostProgram,
  type ProgramPorts,
} from "./hostProgram.ts"
import { holdsControlCharacter } from "./serviceToken.ts"

/** The command line's program name. */
const GH_PROGRAM = "gh"

/** The host `gh` knows a GitHub by: github.com for its own API, else the host the API is served from. */
function githubCliHost(apiUrl: string): string {
  const host = URL.parse(apiUrl)?.hostname.toLowerCase()
  if (host === undefined) {
    throw new Error(
      asRefusal(`github.api_url ${apiUrl} is not a URL, so gh cannot be asked for it`),
    )
  }
  if (host === PUBLIC_API_HOST) {
    return PUBLIC_HOST
  }
  return host
}

/**
 * The token the `gh` login holds for the host `apiUrl` is served from, trimmed. A fresh read each
 * time, so a login or a refresh made since is seen.
 * @throws {Error} A refusal, quoting no token, when `gh` is not installed, gives no answer, holds no
 *   login for the host, or answers with something that cannot be a token.
 */
async function githubCliToken(
  apiUrl: string,
  environment: HostEnvironment = hostEnvironment(),
  ports: ProgramPorts = DEFAULT_PROGRAM_PORTS,
): Promise<string> {
  const host = githubCliHost(apiUrl)
  const executable = await findHostProgram(GH_PROGRAM, environment, ports)
  if (executable === undefined) {
    throw new Error(
      asRefusal(
        "github.token_source names the gh command line, but no gh is on the PATH the host starts with; install gh or set github.token_env instead",
      ),
    )
  }
  const run = await ports.run(
    executable,
    ["auth", "token", "--hostname", host],
    credentialProgramOptions(environment),
  )
  if (run.ended === "failed") {
    throw new Error(asRefusal(`gh gave no token for ${host}: ${run.reason}`))
  }
  const token = run.stdout.trim()
  if (run.code !== 0 || token === "") {
    throw new Error(
      asRefusal(
        `gh holds no login for ${host}; run gh auth login --hostname ${host} in a terminal, then try again`,
      ),
    )
  }
  if (holdsControlCharacter(token)) {
    throw new Error(
      asRefusal(`gh answered with something that is not a token for ${host}; log in to it again`),
    )
  }
  return token
}

export { githubCliToken }

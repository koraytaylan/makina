/**
 * A service's token kept in the system keychain, for a service table whose `token_source` is
 * `keychain`: macOS's login keychain through `security`, and the Secret Service of a Linux desktop
 * through libsecret's `secret-tool`. Each runs as a system program (no shell, a deadline and a byte
 * bound, the few variables it reads), and the token travels to it on its standard input, never on its
 * command line, where `ps` would show it. One item holds a token, found by {@link KEYCHAIN_SERVICE}
 * and an account of the service and the host it is for (`github:github.com`), which a person stores
 * with `makina auth login`. The token is kept in memory only while a request is built; no message
 * quotes it.
 */
import { asRefusal } from "./errorMessage.ts"
import { excerpt, printableText } from "./excerpt.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"
import { type HostPlatform, hasLinuxKernel, hostPlatform } from "./hostPlatform.ts"
import {
  credentialProgramOptions,
  DEFAULT_PROGRAM_PORTS,
  findHostProgram,
  type ProgramPorts,
} from "./hostProgram.ts"
import { MissingKeychainTokenError } from "./keychainMissingError.ts"
import type { ProgramRun } from "./runProgram.ts"
import { holdsControlCharacter } from "./serviceToken.ts"

/** The services whose tokens the keychain can hold. */
type KeychainService = "github" | "gitlab" | "azure" | "jira"

/** The host a service uses when no address specifies otherwise, which `makina auth login` stores for. */
const DEFAULT_KEYCHAIN_HOSTS: Readonly<Partial<Record<KeychainService, string>>> = {
  github: "github.com",
  gitlab: "gitlab.com",
  azure: "dev.azure.com",
}

/** What a keychain item is filed under, beside its account. */
const KEYCHAIN_SERVICE = "makina"
/** macOS's keychain program, by absolute path. */
const SECURITY_PROGRAM = "/usr/bin/security"
/** libsecret's command line, found on the `PATH`. */
const SECRET_TOOL_PROGRAM = "secret-tool"
/** The exit status `security` gives for an item that is not there. */
const SECURITY_NOT_FOUND = 44

/** What the keychain is reached through; a test states its own. */
interface KeychainPorts extends ProgramPorts {
  readonly platform: () => HostPlatform
}

const DEFAULT_KEYCHAIN_PORTS: KeychainPorts = { ...DEFAULT_PROGRAM_PORTS, platform: hostPlatform }

/** How one keychain is spoken to: its program and the arguments and input of each action. */
interface Backend {
  readonly executable: string
  readonly name: string
  readonly read: (account: string) => readonly string[]
  readonly store: (account: string, token: string) => { args: readonly string[]; input: string }
  readonly remove: (account: string) => readonly string[]
  /** Whether a read that exited so found no item. */
  readonly absent: (run: Extract<ProgramRun, { ended: "exited" }>) => boolean
}

/** `text` as one double-quoted word of `security -i`, which reads its commands from standard input. */
function securityQuoted(text: string): string {
  return `"${text.replaceAll(/["\\]/gu, (special) => `\\${special}`)}"`
}

function macBackend(): Backend {
  return {
    executable: SECURITY_PROGRAM,
    name: "the macOS keychain",
    read: (account) => ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"],
    store: (account, token) => ({
      args: ["-i"],
      input: `add-generic-password -U -s ${securityQuoted(KEYCHAIN_SERVICE)} -a ${securityQuoted(account)} -w ${securityQuoted(token)}\n`,
    }),
    remove: (account) => ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account],
    absent: (run) => run.code === SECURITY_NOT_FOUND,
  }
}

function secretToolBackend(executable: string): Backend {
  return {
    executable,
    name: "the system keyring",
    read: (account) => ["lookup", "service", KEYCHAIN_SERVICE, "account", account],
    store: (account, token) => ({
      args: [
        "store",
        "--label",
        `${KEYCHAIN_SERVICE} ${account}`,
        "service",
        KEYCHAIN_SERVICE,
        "account",
        account,
      ],
      input: token,
    }),
    remove: (account) => ["clear", "service", KEYCHAIN_SERVICE, "account", account],
    absent: (run) => run.stderr.trim() === "",
  }
}

/**
 * The keychain of this system.
 * @throws {Error} A refusal on a system with no keychain makina speaks to, or without libsecret's tool.
 */
async function backendOf(environment: HostEnvironment, ports: KeychainPorts): Promise<Backend> {
  const platform = ports.platform()
  if (platform === "macos") {
    return macBackend()
  }
  if (!hasLinuxKernel(platform)) {
    throw new Error(
      asRefusal(
        "the keychain is kept on macOS and on Linux only; give the token in an environment variable instead",
      ),
    )
  }
  const executable = await findHostProgram(SECRET_TOOL_PROGRAM, environment, ports)
  if (executable === undefined) {
    throw new Error(
      asRefusal(
        `the keychain is read with ${SECRET_TOOL_PROGRAM} (libsecret), which is not on the PATH the host starts with; install it or give the token in an environment variable instead`,
      ),
    )
  }
  return secretToolBackend(executable)
}

/** The account a service's token is filed under: the service and the host its address is on. */
function keychainAccount(service: KeychainService, host: string): string {
  return `${service}:${host.toLowerCase()}`
}

/** What one keychain action runs with: the host's environment, the ports and the input the program reads. */
interface Action {
  readonly environment: HostEnvironment
  readonly ports: KeychainPorts
  readonly input?: string
}

/** The run of a keychain action, or the refusal that says why it gave no answer. */
async function runKeychain(
  backend: Backend,
  args: readonly string[],
  action: Action,
): Promise<Extract<ProgramRun, { ended: "exited" }>> {
  const { environment, ports, input } = action
  const run = await ports.run(
    backend.executable,
    args,
    credentialProgramOptions(environment, input),
  )
  if (run.ended === "failed") {
    throw new Error(asRefusal(`${backend.name} gave no answer: ${run.reason}`))
  }
  return run
}

/** Longest sanitized keychain stderr excerpt included in a refusal. */
const MAX_KEYCHAIN_STDERR_CHARACTERS = 200

/** Formats a bounded, sanitized stderr suffix for a failed keychain command. */
function stderrDetail(stderr: string, ...secrets: readonly string[]): string {
  let cleaned = stderr
  for (const secret of secrets) {
    if (secret !== "") {
      cleaned = cleaned.replaceAll(secret, "[redacted]")
    }
  }
  const trimmed = excerpt(printableText(cleaned).trim(), MAX_KEYCHAIN_STDERR_CHARACTERS)
  if (trimmed === "") {
    return ""
  }
  return `: ${trimmed}`
}

/**
 * The token stored for `account`, trimmed.
 * @throws {Error} A refusal, quoting no token, when nothing is stored for the account, the keychain
 *   cannot be read, or what it holds cannot be a token.
 */
async function keychainToken(
  account: string,
  environment: HostEnvironment = hostEnvironment(),
  ports: KeychainPorts = DEFAULT_KEYCHAIN_PORTS,
): Promise<string> {
  const backend = await backendOf(environment, ports)
  const run = await runKeychain(backend, backend.read(account), { environment, ports })
  const token = run.stdout.trim()
  if (run.code !== 0 && backend.absent(run)) {
    throw new MissingKeychainTokenError(
      asRefusal(
        `${backend.name} holds no token for ${account}; run makina auth login ${account.replace(":", " --host ")} in a terminal, then try again`,
      ),
      account,
    )
  }
  if (run.code !== 0) {
    throw new Error(
      asRefusal(
        `${backend.name} could not be read for ${account} (exit ${run.code}${stderrDetail(run.stderr)})`,
      ),
    )
  }
  if (token === "" || holdsControlCharacter(token)) {
    throw new Error(
      asRefusal(`${backend.name} holds something that is not a token for ${account}; log in again`),
    )
  }
  return token
}

/**
 * Stores `token` for `account`, replacing one stored before, and reads it back to prove it is there.
 * @throws {Error} A refusal when the token is empty or holds a control character, the keychain
 *   refuses it, or what is read back differs.
 */
async function storeKeychainToken(
  account: string,
  token: string,
  environment: HostEnvironment = hostEnvironment(),
  ports: KeychainPorts = DEFAULT_KEYCHAIN_PORTS,
): Promise<void> {
  if (token === "" || holdsControlCharacter(token)) {
    throw new Error(
      asRefusal("the token is empty or holds a line break or another control character"),
    )
  }
  const backend = await backendOf(environment, ports)
  const { args, input } = backend.store(account, token)
  const run = await runKeychain(backend, args, { environment, ports, input })
  if (run.code !== 0) {
    throw new Error(
      asRefusal(
        `${backend.name} refused to store the token for ${account} (exit ${run.code}${stderrDetail(run.stderr, token, securityQuoted(token))})`,
      ),
    )
  }
  if ((await keychainToken(account, environment, ports)) !== token) {
    throw new Error(asRefusal(`${backend.name} did not keep the token stored for ${account}`))
  }
}

/**
 * Removes the token stored for `account`; true when one was removed, false when none was stored.
 * @throws {Error} A refusal when the keychain cannot be reached or refuses.
 */
async function removeKeychainToken(
  account: string,
  environment: HostEnvironment = hostEnvironment(),
  ports: KeychainPorts = DEFAULT_KEYCHAIN_PORTS,
): Promise<boolean> {
  const backend = await backendOf(environment, ports)
  const present = await runKeychain(backend, backend.read(account), { environment, ports })
  if (present.code !== 0) {
    if (backend.absent(present)) {
      return false
    }
    throw new Error(
      asRefusal(
        `${backend.name} could not be read for ${account} (exit ${present.code}${stderrDetail(present.stderr)})`,
      ),
    )
  }
  const run = await runKeychain(backend, backend.remove(account), { environment, ports })
  if (run.code !== 0) {
    throw new Error(
      asRefusal(
        `${backend.name} refused to remove the token for ${account} (exit ${run.code}${stderrDetail(run.stderr)})`,
      ),
    )
  }
  return true
}

export type { KeychainPorts, KeychainService }
export {
  DEFAULT_KEYCHAIN_HOSTS,
  keychainAccount,
  keychainToken,
  removeKeychainToken,
  storeKeychainToken,
}

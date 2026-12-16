/**
 * makina's command line: `install`, `update`, `uninstall`, `auth`, `doctor`, `version` and `help`. Each command answers with the lines
 * it prints and its exit status; a refusal or failure is printed on standard error with status 1, and an unknown
 * command is refused with the help.
 */
import { errorMessage, refusalOf } from "@makina/core/errorMessage.ts"
import { type HostPlatform, hostPlatform } from "@makina/core/hostPlatform.ts"
import { unsupportedHostRefusal } from "@makina/core/hostSupport.ts"
import { type AuthContext, authCommand } from "./authCommand.ts"
import { type CliManifest, requireSupportedBun } from "./cliManifest.ts"
import { type DoctorProbes, runDoctor } from "./doctor.ts"
import { type InstallContext, installCommand, uninstallCommand } from "./installCommand.ts"
import { installedVersions } from "./localLauncher.ts"

/** Everything a command needs: the install context, the doctor's probes, the command line's own manifest and the keychain login. */
interface CliContext extends InstallContext {
  readonly manifest: CliManifest
  readonly probes: DoctorProbes
  readonly auth: AuthContext
  readonly bunVersion?: string
  readonly platform?: HostPlatform
}

/** What a command printed and how it ended. */
interface CliOutcome {
  readonly stdout: readonly string[]
  readonly stderr: readonly string[]
  readonly code: number
}

/** The exit status of a refused or failed command, and of a doctor that found something to fix. */
const FAILURE_EXIT_CODE = 1

/** The help, a few lines naming each command. */
function helpLines(manifest: CliManifest): string[] {
  return [
    `makina ${manifest.version}: a software factory for Claude Code and OpenCode.`,
    "",
    "Usage:",
    "  makina install [claude|opencode|all]    install makina for Claude Code, OpenCode or both",
    "  makina update [claude|opencode|all]     update from the installed release channel",
    "  makina uninstall [claude|opencode|all]  remove makina from Claude Code, OpenCode or both",
    "  makina auth login|logout <service>      store or remove a service's token in the keychain",
    "                                          (github, gitlab, azure or jira; --host <host> for another server)",
    "  makina doctor                           check whether this machine can run makina",
    "  makina version                          print makina's version",
    "  makina help                             print this help",
    "",
    "With no host named, install updates the hosts makina is installed for and asks on a first install;",
    "uninstall asks.",
  ]
}

/** Runs the command `argv` names (the words after `makina`). */
async function runCommandLine(argv: readonly string[], context: CliContext): Promise<CliOutcome> {
  const [command, ...words] = argv
  try {
    return await dispatch(command, words, context)
  } catch (error) {
    return { stdout: [], stderr: [errorMessage(error)], code: FAILURE_EXIT_CODE }
  }
}

/** The outcome of a command that succeeded with `lines`. */
function succeeded(lines: readonly string[]): CliOutcome {
  return { stdout: lines, stderr: [], code: 0 }
}

function requireMutatingHostAndBun(context: CliContext): void {
  const unsupported = unsupportedHostRefusal(context.platform ?? hostPlatform())
  if (unsupported !== undefined) {
    throw new Error(unsupported)
  }
  requireSupportedBun(context.manifest.minimumBun, context.bunVersion)
}

/** Runs one command, letting a refusal or failure reach runCommandLine. */
async function dispatch(
  command: string | undefined,
  words: readonly string[],
  context: CliContext,
): Promise<CliOutcome> {
  switch (command) {
    case "update":
    case "install":
      requireMutatingHostAndBun(context)
      return succeeded(await installCommand(words, context, command === "update"))
    case "uninstall":
      requireMutatingHostAndBun(context)
      return succeeded(await uninstallCommand(words, context))
    case "auth":
      requireMutatingHostAndBun(context)
      return succeeded(await authCommand(words, context.auth))
    case "doctor": {
      const report = await runDoctor(context.paths, context.manifest.minimumBun, context.probes)
      if (!report.ok) {
        return { stdout: report.lines, stderr: [], code: FAILURE_EXIT_CODE }
      }
      return succeeded(report.lines)
    }
    case "version":
      if (context.installedRelease) {
        return succeeded([context.manifest.version, ...(await installedVersions(context.paths))])
      }
      return succeeded([context.manifest.version])
    case "--version":
      return succeeded([context.manifest.version])
    case undefined:
    case "help":
    case "--help":
      return succeeded(helpLines(context.manifest))
    default:
      return {
        stdout: [],
        stderr: [
          refusalOf(`makina has no command ${command}.`),
          "",
          ...helpLines(context.manifest),
        ],
        code: FAILURE_EXIT_CODE,
      }
  }
}

export type { CliContext, CliOutcome }
export { FAILURE_EXIT_CODE, runCommandLine }

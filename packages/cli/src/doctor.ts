/**
 * `makina doctor`: one screen that says whether this machine can run makina. Each line is marked `ok`, `note` (worth
 * knowing, blocks nothing) or `fix` (blocks a run), says what is wrong and what to do, and the command succeeds only
 * when no line is marked `fix`.
 */
import { homedir } from "node:os"
import process from "node:process"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { printableStart } from "@makina/core/excerpt.ts"
import { MAKINA_DOCTOR_DIRECTORY_KEY } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { tryRepositoryRoot } from "@makina/core/gitRepository.ts"
import { hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { type HostPlatform, hostPlatform, PLATFORM_NAMES } from "@makina/core/hostPlatform.ts"
import { checkoutOnlySandboxAvailable } from "@makina/core/roleCheckoutOnly.ts"
import { sandboxAvailable } from "@makina/core/roleConfinement.ts"
import { roleCeiling } from "@makina/core/roleRuntimeSetting.ts"
import { versionAtLeast } from "./cliManifest.ts"
import { type DoctorLine, hostLines, type SandboxAnswer, sandboxLine } from "./doctorHosts.ts"
import { findProgram, type ProgramFinder } from "./hosts.ts"
import type { SnapshotPaths } from "./snapshotStore.ts"

/** What the doctor looks at; each is this machine's unless a test passes its own. */
interface DoctorProbes {
  /** install.sh starts Bun in a clean directory and passes the original location separately. */
  readonly invocationDirectory?: string
  readonly platform: HostPlatform
  readonly bunVersion: string
  /** Git's own `--version` line; rejects when Git cannot run. */
  readonly gitVersion: () => Promise<string>
  /** Whether role shells can be sandboxed here, plainly and checkout-only; rejects when the probe could not tell. */
  readonly sandbox: () => Promise<SandboxAnswer>
  readonly find: ProgramFinder
}

/** What the doctor reports: its lines, and whether nothing blocks a run. */
interface DoctorReport {
  readonly lines: readonly string[]
  readonly ok: boolean
}

/** Each line's mark, padded so the text lines up. */
const MARK_WIDTH = 6

/**
 * The oldest Git makina runs on: it is the oldest the suite is run with, and `git merge-tree --write-tree`, which the
 * landing checks use, does not exist before 2.38.
 */
const MINIMUM_GIT = "2.39"

/** The version in Git's own `--version` line, such as `git version 2.39.5 (Apple Git-154)`. */
const GIT_VERSION = /\b(?<version>\d+(?:\.\d+)+)/u

/** The sandbox answer on `platform`, avoiding unsupported or duplicate probes. */
async function probeHostSandbox(platform: HostPlatform, directory: string): Promise<SandboxAnswer> {
  if (platform === "windows" || platform === "other") {
    return { plain: false, checkoutOnly: false }
  }
  if (platform === "macos") {
    const available = await checkoutOnlySandboxAvailable(directory)
    return { plain: available, checkoutOnly: available }
  }
  const [plain, checkoutOnly] = await Promise.all([
    sandboxAvailable(directory),
    checkoutOnlySandboxAvailable(directory, ["--clearenv"]),
  ])
  return { plain, checkoutOnly }
}

/** The probes of this machine, run in `directory`. */
function machineProbes(directory: string = homedir()): DoctorProbes {
  const platform = hostPlatform()
  return {
    platform,
    invocationDirectory: hostEnvironment()[MAKINA_DOCTOR_DIRECTORY_KEY] ?? process.cwd(),
    bunVersion: Bun.version,
    gitVersion: async () => (await gitOk(directory, ["--version"])).trim(),
    sandbox: () => probeHostSandbox(platform, directory),
    find: findProgram,
  }
}

const MAX_SETTINGS_LINE = 500

/** Inspect only this checkout's effective settings. Never print commands or register credentials. */
async function settingsLines(
  directory?: string,
): Promise<{ lines: DoctorLine[]; concurrency?: number }> {
  if (!directory) {
    return { lines: [] }
  }
  try {
    const root = await tryRepositoryRoot(directory)
    if (!root) {
      return { lines: [] }
    }
    // Keep the CLI startup graph dependency-free. Only a checkout inspection needs the host's parsers.
    const { describeSettings }: typeof import("./doctorSettings.ts") = await import(
      import.meta.resolve("./doctorSettings.ts")
    )
    const { lines, concurrency } = await describeSettings(root)
    return {
      concurrency,
      lines: lines.map((text) => ({
        mark: "ok",
        text: printableStart(text, MAX_SETTINGS_LINE),
      })),
    }
  } catch (error) {
    return {
      lines: [{ mark: "fix", text: printableStart(errorMessage(error), MAX_SETTINGS_LINE) }],
    }
  }
}

/** Whether makina runs on `platform` at all. */
function platformLine(platform: HostPlatform): DoctorLine {
  const name = PLATFORM_NAMES[platform]
  if (platform === "windows") {
    return {
      mark: "fix",
      text: "Platform: Windows. makina does not run on Windows itself; install WSL 2 and run makina inside its Linux.",
    }
  }
  if (platform === "other") {
    return { mark: "fix", text: `Platform: ${name}. makina runs on Linux, WSL 2 and macOS only.` }
  }
  return { mark: "ok", text: `Platform: ${name}.` }
}

function claudeCapacity(concurrency: number): DoctorLine[] {
  try {
    const limit = roleCeiling()
    if (concurrency > limit) {
      return [
        {
          mark: "fix",
          text: `Claude Code allows ${limit} concurrent roles in this environment. Reduce concurrency from ${concurrency} to ${limit} or lower in factory.toml.`,
        },
      ]
    }
    return []
  } catch (error) {
    return [{ mark: "fix", text: `Claude Code cannot start roles. ${errorMessage(error)}` }]
  }
}

/** Whether this Bun is new enough. */
function bunLine(version: string, minimum: string): DoctorLine {
  if (!versionAtLeast(version, minimum)) {
    return {
      mark: "fix",
      text: `Bun: ${version}, older than the ${minimum} makina needs; run bun upgrade (see https://bun.sh).`,
    }
  }
  return { mark: "ok", text: `Bun: ${version}.` }
}

/** Whether Git runs, and whether it is new enough; a version line that names no version blocks nothing. */
async function gitLine(probes: DoctorProbes): Promise<DoctorLine> {
  try {
    const line = await probes.gitVersion()
    const version = GIT_VERSION.exec(line)?.groups?.version
    if (version === undefined) {
      return {
        mark: "note",
        text: `Git: ${line}. Its version could not be read; makina needs Git ${MINIMUM_GIT} or later.`,
      }
    }
    if (!versionAtLeast(version, MINIMUM_GIT)) {
      return {
        mark: "fix",
        text: `Git: ${version}, older than the ${MINIMUM_GIT} makina needs; upgrade Git and run makina doctor again.`,
      }
    }
    return { mark: "ok", text: `Git: ${line}.` }
  } catch (error) {
    return {
      mark: "fix",
      text: `Git: it did not run (${errorMessage(error)}); install Git and run makina doctor again.`,
    }
  }
}

/** The sandbox answer, or the reason the probe could not give one. */
async function sandboxAnswer(probes: DoctorProbes): Promise<SandboxAnswer | string> {
  try {
    return await probes.sandbox()
  } catch (error) {
    return errorMessage(error)
  }
}

/**
 * Looks at this machine and the installs at `paths`, and reports each finding. Nothing is written.
 * @param minimumBun The oldest Bun makina runs on, from the command line's manifest.
 */
async function runDoctor(
  paths: SnapshotPaths,
  minimumBun: string,
  probes: DoctorProbes = machineProbes(),
): Promise<DoctorReport> {
  const sandboxPromise = sandboxAnswer(probes)
  const [sandbox, gitResult, hosts, settings] = await Promise.all([
    sandboxPromise,
    gitLine(probes),
    hostLines(paths, probes.find, sandboxPromise),
    settingsLines(probes.invocationDirectory),
  ])
  const found: DoctorLine[] = [
    platformLine(probes.platform),
    bunLine(probes.bunVersion, minimumBun),
    gitResult,
    sandboxLine(sandbox, probes.platform),
    ...hosts.lines,
    ...settings.lines,
  ]
  const generalFailure = found.some((line) => line.mark === "fix")
  if (hosts.claudeReady && settings.concurrency !== undefined) {
    found.push(...claudeCapacity(settings.concurrency))
  }
  const ok = found.every((line) => line.mark !== "fix")
  let verdict = "Nothing blocks a run: start a session in a repository and run /makina-init."
  if (generalFailure) {
    verdict = "makina cannot run here yet: fix each line marked fix, then run makina doctor again."
  } else if (!ok) {
    verdict = "Fix the Claude Code settings before running it in this checkout."
  } else if (settings.lines.length > 0) {
    verdict = "Nothing blocks a run in this checkout."
  }
  return {
    lines: [...found.map((line) => `${line.mark.padEnd(MARK_WIDTH)}${line.text}`), verdict],
    ok,
  }
}

export type { DoctorProbes }
export { machineProbes, runDoctor }

import { randomUUID } from "node:crypto"
import { mkdir, rename, rm, symlink } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import {
  CURRENT_CLAUDE_SNAPSHOT,
  CURRENT_SNAPSHOT,
  MAX_CURRENT_SNAPSHOT_BYTES,
  pointedDirectory,
  SNAPSHOT_RELEASE,
} from "@makina/core/deployedSnapshot.ts"
import { failAfterCleanup } from "@makina/core/dispose.ts"
import { errorMessage, refusalOf } from "@makina/core/errorMessage.ts"
import { shellQuote } from "@makina/core/execution.ts"
import { readBoundedStateFile } from "@makina/core/fsBoundedRead.ts"
import { lstatIfPresent, PRIVATE_DIRECTORY_MODE } from "@makina/core/fsPath.ts"
import { hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { runShellWith } from "@makina/core/runShell.ts"
import { HOST_NAMES, HOST_PROGRAMS, type HostChoice, servesHost } from "./hosts.ts"
import { INSTALL_SCRIPT } from "./releaseSource.ts"
import { launcherLink, markedSnapshot, type SnapshotPaths } from "./snapshotStore.ts"

const MAKINA_VERSION_KEY = "MAKINA_VERSION"
const UPDATE_TIMEOUT_MS = 1_800_000

function releaseSnapshot(path: string): boolean {
  return SNAPSHOT_RELEASE.test(basename(path))
}

/** Only the exact absolute links this installer creates belong to it, even after a snapshot was lost. */
async function launcherTarget(path: string, home: string): Promise<string | undefined> {
  const target = await launcherLink(path)
  if (
    target === undefined ||
    (target === join(home, basename(dirname(target)), INSTALL_SCRIPT) &&
      releaseSnapshot(dirname(target)))
  ) {
    return target
  }
  throw new Error(
    `${path} already belongs to another command. Makina left it unchanged. Move it aside or keep using install.sh.`,
  )
}

/** Publish under the snapshot install guard, after the hosts are pinned. A collision never replaces another program. */
async function changeLauncher(
  path: string,
  home: string,
  target: string | undefined,
): Promise<void> {
  const previous = await launcherTarget(path, home)
  if (previous === target) {
    return
  }
  if (target === undefined) {
    await rm(path)
    return
  }
  if (previous === undefined) {
    await mkdir(dirname(path), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
    await symlink(target, path)
    return
  }
  const temporary = `${path}.${randomUUID()}`
  await symlink(target, temporary)
  try {
    if ((await launcherTarget(path, home)) !== previous) {
      throw new Error(`${path} changed. Retry the install.`)
    }
    await rename(temporary, path)
  } catch (error) {
    await failAfterCleanup(error, [() => rm(temporary, { force: true })], "launcher")
  }
}

/** A launcher failure after the host changes is a warning. Never report an installed host as rolled back. */
async function refreshLauncher(paths: SnapshotPaths, snapshots: readonly string[]): Promise<void> {
  const path = paths.launcher
  if (!path) {
    return
  }
  try {
    const snapshot = snapshots.find(releaseSnapshot)
    let target: string | undefined
    if (snapshot && (await markedSnapshot(snapshot))) {
      const script = join(snapshot, INSTALL_SCRIPT)
      if ((await lstatIfPresent(script))?.isFile()) {
        target = script
      }
    }
    // An older release or a developer deploy can keep using this CLI until the last host is removed.
    if (snapshots.length > 0 && !target) {
      return
    }
    await changeLauncher(path, paths.snapshotHome, target)
    if (target) {
      paths.cleanupWarnings?.push(`Local command at ${path}.`)
      if (Bun.which("makina") !== path) {
        paths.cleanupWarnings?.push(
          'To use makina on PATH, run export PATH="$HOME/.local/bin:$PATH"',
        )
      }
    }
  } catch (error) {
    paths.cleanupWarnings?.push(
      `Could not update the local command at ${path}. ${errorMessage(error)} The host changes remain in effect.`,
    )
  }
}

const DEVELOP_SNAPSHOT = /-dev\.\d+-[^-]+$/u
const POINTER = { claude: CURRENT_CLAUDE_SNAPSHOT, opencode: CURRENT_SNAPSHOT }

async function activeSnapshots(home: string, host: HostChoice) {
  const programs = HOST_PROGRAMS.filter((program) => servesHost(host, program))
  const snapshots = await Promise.all(
    programs.map(async (program) => {
      const text = await readBoundedStateFile(
        join(home, POINTER[program]),
        MAX_CURRENT_SNAPSHOT_BYTES,
      )
      const path = text && pointedDirectory(text)
      if (!path) {
        return []
      }
      return [{ program, name: basename(path) }]
    }),
  )
  return snapshots.flat()
}

async function installedVersions(paths: SnapshotPaths): Promise<string[]> {
  const active = await activeSnapshots(paths.snapshotHome, "all")
  return active.map(({ program, name }) => `${HOST_NAMES[program]}: ${name}`)
}

function channel(name: string): string {
  if (DEVELOP_SNAPSHOT.test(name)) {
    return "develop"
  }
  return "latest"
}

/** Hosts can be pinned to different releases. Never switch tracks implicitly on a joint update. */
async function updateChannel(paths: SnapshotPaths, host: HostChoice): Promise<string> {
  const requested = hostEnvironment()[MAKINA_VERSION_KEY]
  if (requested) {
    return requested
  }
  const snapshots = await activeSnapshots(paths.snapshotHome, host)
  const channels = new Set(
    snapshots.filter(({ name }) => releaseSnapshot(name)).map(({ name }) => channel(name)),
  )
  if (channels.size > 1) {
    throw new Error(
      refusalOf(
        "the hosts use different release channels. Run makina update claude or makina update opencode.",
      ),
    )
  }
  return [...channels][0] ?? channel(basename(paths.repository))
}

/** Run the packaged bootstrapper from a clean directory. Only an update needs the network. */
async function updateRelease(
  paths: SnapshotPaths,
  host: HostChoice,
  onOutput?: (text: string) => void,
): Promise<string[]> {
  const version = await updateChannel(paths, host)
  const command = `cd / && ${MAKINA_VERSION_KEY}=${shellQuote(version)} /bin/sh ${shellQuote(join(paths.repository, INSTALL_SCRIPT))} --supervised-update install ${host}`
  const result = await runShellWith(paths.repository, command, {
    timeoutMs: UPDATE_TIMEOUT_MS,
    onOutput,
  })
  if (onOutput && !result.terminated) {
    if (result.code !== 0) {
      throw new Error(`makina update failed with exit status ${result.code}.`)
    }
    return []
  }
  if (result.code !== 0) {
    throw new Error(`makina update failed. ${result.output.trim()}`)
  }
  return result.output.trimEnd().split("\n")
}

export { installedVersions, MAKINA_VERSION_KEY, refreshLauncher, releaseSnapshot, updateRelease }

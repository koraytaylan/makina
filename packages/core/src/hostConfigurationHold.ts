/**
 * The placeholders that hold host configuration (hostConfigurationPaths.ts) where bubblewrap cannot: it binds only
 * what exists, so a name absent at a checkout's root could be made there by a role's shell. Only under bubblewrap,
 * and only in a linked checkout, which the host made; nothing is ever created in a person's own working tree.
 *
 * The directories `.opencode`, `.claude` and `.agents` are made empty, once, before a role's session is created,
 * and stay for the checkout's life: Git shows no empty directory, and OpenCode loads one that is there before a
 * session is located in the directory without a second look, where one that appears under a located session makes it
 * load its plugins again. The settings files `opencode.json` and `opencode.jsonc` must be regular files, which Git
 * shows as untracked, so they exist only while a role's shell command runs. A host killed in between leaves them
 * behind; the next preparation sweeps them.
 *
 * Not held: `.mcp.json` and `.worktreeinclude` absent at the root, and every absent name below the root. A host
 * never loads from below the directory a session is located in, and the host judges a task's changed paths, at any
 * depth, before they land.
 */
import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { failAfterCleanup } from "./dispose.ts"
import { errorCode } from "./errorMessage.ts"
import {
  lstatIfPresent,
  PERMISSION_MODULUS,
  PRIVATE_FILE_MODE,
  unlessAbsent,
  unlessMissing,
  writeFileAtomic,
} from "./fsPath.ts"
import { git } from "./git.ts"
import { WORKTREE_CONFIGURATION } from "./gitDirectoryNames.ts"
import { type HostPlatform, hostPlatform } from "./hostPlatform.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { roleConfinement, sandboxMechanism } from "./roleConfinement.ts"
import { bashWritesSharedGit, type Confinement, HOOKS_DIRECTORY } from "./roleConfinementScope.ts"
import { createKeyedSerializer, forEachSequentially } from "./sequential.ts"

/** The directories made for a checkout's life. */
const HOST_CONFIGURATION_PLACEHOLDER_DIRECTORIES: readonly string[] = [
  ".opencode",
  ".claude",
  ".agents",
]

/** The settings files made for the time of one command. */
const HOST_CONFIGURATION_PLACEHOLDER_FILES: readonly string[] = ["opencode.json", "opencode.jsonc"]

/** The mode of a placeholder directory. */
const PLACEHOLDER_DIRECTORY_MODE = 0o755

/**
 * The mode of a placeholder file: no one may write it. Git checks a tracked file out as 0644 or 0755, so a file of
 * this mode and no content is a placeholder, and no file a person has.
 */
const PLACEHOLDER_FILE_MODE = 0o444

/** The label of a failed removal of the placeholder files. */
const PLACEHOLDER_CLEANUP_LABEL = "host configuration placeholder"

/** The commands running in one checkout, and the placeholder files this process made for them. */
interface RunningCommands {
  count: number
  made: string[]
  excludeFile?: string
}

const PLACEHOLDER_EXCLUDE_NAME = "makina-placeholder-exclude"

/** The process-wide state: each checkout's running commands, and the one queue its entries and exits run in. */
interface PlaceholderState {
  checkouts: Map<string, RunningCommands>
  serialized: ReturnType<typeof createKeyedSerializer>
}

/** The state shared by every plugin instance of the process, so two instances never count a checkout apart. */
function placeholderState(): PlaceholderState {
  return reloadSafeRegistry<PlaceholderState>("host-configuration-placeholders", () => ({
    checkouts: new Map(),
    serialized: createKeyedSerializer(),
  }))
}

/** Whether a role of `confinement` is held by placeholders: under bubblewrap, in a linked checkout. */
function heldByPlaceholders(confinement: Confinement, platform: HostPlatform): boolean {
  return sandboxMechanism(platform) === "bubblewrap" && !bashWritesSharedGit(confinement)
}

/** Runs `make`, which creates a path, and answers whether it did: false when anything already has the name. */
async function madeUnlessPresent(make: () => Promise<unknown>): Promise<boolean> {
  try {
    await make()
    return true
  } catch (error) {
    if (errorCode(error) === "EEXIST") {
      return false
    }
    throw error
  }
}

/**
 * Makes an empty directory of each declared placeholder name at `checkout`'s root where nothing has the name; a
 * file, a directory or a link, dangling or not, is left as it is.
 */
async function makeHostConfigurationDirectories(checkout: string): Promise<void> {
  await Promise.all(
    HOST_CONFIGURATION_PLACEHOLDER_DIRECTORIES.map((name) =>
      madeUnlessPresent(() => mkdir(join(checkout, name), { mode: PLACEHOLDER_DIRECTORY_MODE })),
    ),
  )
}

/** Removes `path` when it is still an empty regular file of the placeholder mode. */
async function removeIfPlaceholder(path: string): Promise<void> {
  const info = await lstatIfPresent(path)
  if (
    info?.isFile() === true &&
    info.size === 0 &&
    info.mode % PERMISSION_MODULUS === PLACEHOLDER_FILE_MODE
  ) {
    await unlessMissing(unlink(path))
  }
}

/**
 * Removes a root `opencode.json` or `opencode.jsonc` of `checkout` that is a regular file of size zero and mode
 * exactly 0444: a placeholder a killed host left. Git checks a tracked file out as 0644 or 0755, so no file a
 * person keeps is that. Anything else of those names is left.
 */
async function sweepHostConfigurationFiles(checkout: string): Promise<void> {
  await forEachSequentially(HOST_CONFIGURATION_PLACEHOLDER_FILES, (name) =>
    removeIfPlaceholder(join(checkout, name)),
  )
}

/** The mode of the empty worktree configuration the host makes in a shared Git directory. */
const SHARED_CONFIGURATION_MODE = 0o644

/** The mode of the empty hooks directory the host makes in a shared Git directory: what `git init` makes. */
const SHARED_HOOKS_MODE = 0o755

/**
 * Makes, in the shared Git directory `commonDirectory` of a main working tree's role, an empty `config.worktree`
 * file and an empty `hooks` directory where nothing has those names (a file, a directory or a link, dangling or
 * not, is left as it is). Bubblewrap binds a path only where one exists (sharedGitPathsHeld), so a role that
 * writes this directory from its shell could otherwise make them: Git reads `config.worktree` as configuration
 * once the repository enables worktree configuration, and the person's own next commit runs a hook. An empty
 * worktree configuration says nothing, whether or not the extension is on, and a Git directory without sample
 * hooks is what `git init` makes with no template.
 *
 * `commondir` is not made: a file of that name redirects Git to another directory, and the host's runner
 * already refuses one that appears (refuseRedirectedGitDirectory in gitDirectoryGuard.ts).
 */
async function makeSharedGitPlaceholders(commonDirectory: string): Promise<void> {
  const worktree = join(commonDirectory, WORKTREE_CONFIGURATION)
  const hooks = join(commonDirectory, HOOKS_DIRECTORY)
  const [madeWorktree, madeHooks] = await Promise.all([
    madeUnlessPresent(() =>
      writeFile(worktree, "", { flag: "wx", mode: SHARED_CONFIGURATION_MODE }),
    ),
    madeUnlessPresent(() => mkdir(hooks, { mode: SHARED_HOOKS_MODE })),
  ])
  // The creation modes are cut by the umask; these two are what the person's Git directory has.
  if (madeWorktree) {
    await chmod(worktree, SHARED_CONFIGURATION_MODE)
  }
  if (madeHooks) {
    await chmod(hooks, SHARED_HOOKS_MODE)
  }
}

/**
 * Prepares `checkout` for a role session that is about to be created in it, under bubblewrap only. A linked
 * checkout is given its placeholder directories after the placeholder files a killed host left are swept,
 * unless a command of this process runs there; a main working tree's role is given the empty `config.worktree`
 * and `hooks` of its shared Git directory ({@link makeSharedGitPlaceholders}). It must run before the host's
 * session for the role exists. Elsewhere, and for a directory that is no repository (whose role's
 * environment is refused later, where it matters), it does nothing.
 */
async function prepareHostConfiguration(
  checkout: string,
  platform: HostPlatform = hostPlatform(),
): Promise<void> {
  if (sandboxMechanism(platform) !== "bubblewrap") {
    return
  }
  let confinement: Confinement
  try {
    confinement = await roleConfinement(checkout)
  } catch {
    return
  }
  if (bashWritesSharedGit(confinement)) {
    await makeSharedGitPlaceholders(confinement.commonDirectory)
    return
  }
  const { serialized, checkouts } = placeholderState()
  await serialized.run(confinement.checkout, async () => {
    if (checkouts.get(confinement.checkout) === undefined) {
      await sweepHostConfigurationFiles(confinement.checkout)
    }
  })
  await makeHostConfigurationDirectories(confinement.checkout)
}

/** Write a temporary `core.excludesFile` in `gitDirectory` hiding only host-planted `made` placeholders. */
async function writePlaceholderExcludes(
  checkout: string,
  gitDirectory: string,
  made: readonly string[],
): Promise<string | undefined> {
  if (made.length === 0) {
    return undefined
  }
  const existing = await git(checkout, ["config", "--path", "--get", "core.excludesFile"]).catch(
    () => undefined,
  )
  let inherited = ""
  if (existing?.code === 0 && existing.stdout.trim() !== "") {
    inherited = await unlessAbsent(readFile(existing.stdout.trim(), "utf8"), "")
    if (inherited !== "" && !inherited.endsWith("\n")) {
      inherited += "\n"
    }
  }
  const excludeFile = join(gitDirectory, PLACEHOLDER_EXCLUDE_NAME)
  const rules = made.map((file) => `/${basename(file)}`).join("\n")
  await writeFileAtomic(excludeFile, `${inherited}${rules}\n`, { mode: PRIVATE_FILE_MODE })
  return excludeFile
}

/** Counts a command in at `checkout` and makes the placeholder files no one has made. */
async function enter(
  checkout: string,
  gitDirectory: string,
  state: PlaceholderState,
): Promise<void> {
  const running = state.checkouts.get(checkout) ?? { count: 0, made: [] }
  state.checkouts.set(checkout, running)
  running.count += 1
  try {
    await forEachSequentially(HOST_CONFIGURATION_PLACEHOLDER_FILES, async (name) => {
      const path = join(checkout, name)
      const made = await madeUnlessPresent(() =>
        writeFile(path, "", { flag: "wx", mode: PLACEHOLDER_FILE_MODE }),
      )
      if (made) {
        // The creation mode is cut by the umask, which may leave a mode a person's file could have.
        await chmod(path, PLACEHOLDER_FILE_MODE)
        running.made.push(path)
      }
    })
    if (running.excludeFile === undefined) {
      running.excludeFile = await writePlaceholderExcludes(checkout, gitDirectory, running.made)
    }
  } catch (error) {
    return failAfterCleanup(error, [() => leave(checkout, state)], PLACEHOLDER_CLEANUP_LABEL)
  }
}

/** Counts a command out of `checkout`; the last one removes the placeholder files this process made, if still empty. */
async function leave(checkout: string, state: PlaceholderState): Promise<void> {
  const running = state.checkouts.get(checkout)
  if (running === undefined) {
    return
  }
  running.count -= 1
  if (running.count > 0) {
    return
  }
  state.checkouts.delete(checkout)
  await forEachSequentially(running.made, removeIfPlaceholder)
  if (running.excludeFile !== undefined) {
    await unlessMissing(unlink(running.excludeFile))
  }
}

/**
 * Runs `run`, one role shell command in the sandbox of `confinement`, with the settings files `opencode.json` and
 * `opencode.jsonc` present at the checkout's root when it started: under bubblewrap, in a linked checkout, each of
 * the two that is absent is made empty and read-only (0444), exclusively, and the sandbox then binds it read-only.
 * Absent placeholders created by the host are hidden from Git via a temporary `core.excludesFile` passed to `run`.
 */
async function withHostConfigurationFiles<T>(
  confinement: Confinement,
  run: (excludesFile?: string) => Promise<T>,
  platform: HostPlatform = hostPlatform(),
): Promise<T> {
  if (!heldByPlaceholders(confinement, platform)) {
    return run()
  }
  const { checkout, gitDirectory } = confinement
  const state = placeholderState()
  await state.serialized.run(checkout, () => enter(checkout, gitDirectory, state))
  const excludeFile = state.checkouts.get(checkout)?.excludeFile
  let result: T
  try {
    result = await run(excludeFile)
  } catch (error) {
    return failAfterCleanup(
      error,
      [() => state.serialized.run(checkout, () => leave(checkout, state))],
      PLACEHOLDER_CLEANUP_LABEL,
    )
  }
  await state.serialized.run(checkout, () => leave(checkout, state))
  return result
}

export {
  HOST_CONFIGURATION_PLACEHOLDER_DIRECTORIES,
  HOST_CONFIGURATION_PLACEHOLDER_FILES,
  makeHostConfigurationDirectories,
  prepareHostConfiguration,
  sweepHostConfigurationFiles,
  withHostConfigurationFiles,
}

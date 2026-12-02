/**
 * Per-user Makina state location and the repository keys that name per-repository
 * state beneath it; every path stays outside every repository checkout.
 */
import { createHash } from "node:crypto"
import { realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { gitCommonDir } from "./gitRepository.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"

const REPOSITORY_HASH_LENGTH = 8

/** The home-relative `.local` tree that holds the XDG state and data defaults. */
const LOCAL_TREE: readonly string[] = [".local"]

/** Directory name of Makina's own tree under each XDG base directory (state and data). */
const MAKINA_STATE_DIRECTORY = "makina"

/** The home-relative default of `XDG_STATE_HOME`, used when that variable is unset or empty. */
const XDG_STATE_DEFAULT: readonly string[] = [...LOCAL_TREE, "state"]

/** The home-relative default of `XDG_DATA_HOME`, used when that variable is unset or empty. */
const XDG_DATA_DEFAULT: readonly string[] = [...LOCAL_TREE, "share"]

/** The XDG base directory `variable` names, or `fallback` under the home directory when unset or empty. */
function xdgHome(
  variable: string,
  fallback: readonly string[],
  environment: HostEnvironment = hostEnvironment(),
): string {
  return environment[variable] || join(homedir(), ...fallback)
}

/** Makina's per-user state root, honoring `XDG_STATE_HOME` and outside every repository. */
function makinaStateHome(): string {
  return join(xdgHome("XDG_STATE_HOME", XDG_STATE_DEFAULT), MAKINA_STATE_DIRECTORY)
}

/** The user's XDG data home (`XDG_DATA_HOME`), where hosts keep their own per-user data. */
function xdgDataHome(): string {
  return xdgHome("XDG_DATA_HOME", XDG_DATA_DEFAULT)
}

/** Per-repository staging key: a readable name plus a hash of the root path. */
function repoKey(root: string): string {
  const hash = createHash("sha1")
    .update(resolve(root))
    .digest("hex")
    .slice(0, REPOSITORY_HASH_LENGTH)
  const name = basename(resolve(root)).replace(/[^a-zA-Z0-9._-]+/gu, "-") || "repo"
  return `${name}-${hash}`
}

/** Basename of a non-bare repository's shared Git directory inside its main worktree. */
const MAIN_GIT_DIRECTORY = ".git"

/**
 * One identity for every checkout of a repository, keyed on its shared Git
 * directory: the main worktree that owns `.git` (spelled exactly as `root`
 * when `root` is that worktree, so existing per-repository state keeps its
 * key), or the common Git directory itself for a bare or separately located
 * repository. A linked worktree therefore shares its main checkout's identity.
 * A path Git cannot resolve (absent, or outside any repository) keeps the
 * per-checkout identity `root`.
 */
async function repositoryIdentity(root: string): Promise<string> {
  const common = await gitCommonDir(root).catch(() => "")
  if (!common) {
    return root
  }
  if (basename(common) !== MAIN_GIT_DIRECTORY) {
    return common
  }
  const main = dirname(common)
  const [checkout, owner] = await Promise.all([realpath(root), realpath(main)])
  if (checkout === owner) {
    return root
  }
  return main
}

export {
  LOCAL_TREE,
  MAKINA_STATE_DIRECTORY,
  makinaStateHome,
  repoKey,
  repositoryIdentity,
  XDG_DATA_DEFAULT,
  XDG_STATE_DEFAULT,
  xdgDataHome,
}

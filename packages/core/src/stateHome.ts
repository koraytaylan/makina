/**
 * Per-user Makina state location and the repository keys that name per-repository
 * state beneath it; every path stays outside every repository checkout.
 */
import { createHash } from "node:crypto"
import { lstat, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { XDG_DATA_HOME_KEY, XDG_STATE_HOME_KEY } from "./externalKeys.ts"
import { pathPresent } from "./fsPath.ts"
import { COMMON_DIRECTORY_FILE } from "./gitDirectoryNames.ts"
import { gitCommonDir, tryRepositoryRoot } from "./gitRepository.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"

const REPOSITORY_HASH_LENGTH = 8

/** The home-relative `.local` tree that holds the XDG state and data defaults. */
const LOCAL_TREE: readonly string[] = [".local"]

/** Directory name of Makina's own tree under each XDG base directory (state and data). */
const MAKINA_STATE_DIRECTORY = "makina"

/** The home-relative default of `XDG_STATE_HOME`, used when that variable names no absolute path. */
const XDG_STATE_DEFAULT: readonly string[] = [...LOCAL_TREE, "state"]

/** The home-relative default of `XDG_DATA_HOME`, used when that variable names no absolute path. */
const XDG_DATA_DEFAULT: readonly string[] = [...LOCAL_TREE, "share"]

/**
 * The XDG base directory `variable` names, or `fallback` under the home directory when it is unset, empty
 * or relative: the XDG specification ignores a relative value, which would follow the working directory.
 */
function xdgHome(
  variable: string,
  fallback: readonly string[],
  environment: HostEnvironment = hostEnvironment(),
): string {
  const named = environment[variable]
  if (named !== undefined && isAbsolute(named)) {
    return named
  }
  return join(homedir(), ...fallback)
}

/** Makina's per-user state root, honoring `XDG_STATE_HOME` and outside every repository. */
function makinaStateHome(): string {
  return join(xdgHome(XDG_STATE_HOME_KEY, XDG_STATE_DEFAULT), MAKINA_STATE_DIRECTORY)
}

/** The user's XDG data home (`XDG_DATA_HOME`), where hosts keep their own per-user data. */
function xdgDataHome(): string {
  return xdgHome(XDG_DATA_HOME_KEY, XDG_DATA_DEFAULT)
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

/**
 * Settles when the failed common-directory query of `root` leaves `root` its own identity: `root` does
 * not exist, or Git runs there and names no work tree.
 * @throws {unknown} `failure` when Git names a work tree there, and the failure of a Git that cannot run.
 */
async function withoutRepository(root: string, failure: unknown): Promise<undefined> {
  if ((await pathPresent(root)) && (await tryRepositoryRoot(root)) !== undefined) {
    throw failure
  }
}

/** Basename of a non-bare repository's shared Git directory inside its main worktree. */
const MAIN_GIT_DIRECTORY = ".git"
/** Registry name and bound of the stat-validated repository identity cache. */
const IDENTITY_CACHE_NAME = "stateHome.repositoryIdentity"
const MAX_IDENTITY_CACHE = 64

interface CachedRepositoryIdentity {
  readonly signature: string
  readonly identity: string
}

function statSignature(st: {
  ino: bigint
  size: bigint
  mtimeNs: bigint
  ctimeNs: bigint
}): string {
  return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
}

async function identityCacheSignature(root: string): Promise<string | undefined> {
  try {
    const resolved = resolve(root)
    const gitPath = join(resolved, MAIN_GIT_DIRECTORY)
    const [rootStat, gitStat] = await Promise.all([
      lstat(resolved, { bigint: true }),
      lstat(gitPath, { bigint: true }),
    ])
    if (gitStat.isDirectory()) {
      const common = await lstat(join(gitPath, COMMON_DIRECTORY_FILE), { bigint: true }).catch(
        () => undefined,
      )
      let commonSig = "none"
      if (common !== undefined) {
        commonSig = statSignature(common)
      }
      return `${statSignature(rootStat)}|dir:${gitStat.dev}:${gitStat.ino}:${commonSig}`
    }
    return `${statSignature(rootStat)}|${statSignature(gitStat)}`
  } catch {
    return undefined
  }
}

async function resolveRepositoryIdentity(root: string): Promise<string> {
  const common = await gitCommonDir(root).catch((failure: unknown) =>
    withoutRepository(root, failure),
  )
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

/**
 * One identity for every checkout of a repository, keyed on its shared Git
 * directory: the main worktree that owns `.git` (spelled exactly as `root`
 * when `root` is that worktree, so existing per-repository state keeps its
 * key), or the common Git directory itself for a bare or separately located
 * repository. A linked worktree therefore shares its main checkout's identity.
 * A path that does not exist, or that Git answers lies in no repository, keeps
 * the per-checkout identity `root`.
 * @throws {Error} When Git cannot run in `root`, which is never read as no repository.
 */
async function repositoryIdentity(root: string): Promise<string> {
  const cache = reloadSafeRegistry(
    IDENTITY_CACHE_NAME,
    () => new Map<string, CachedRepositoryIdentity>(),
  )
  const signature = await identityCacheSignature(root)
  if (signature === undefined) {
    cache.delete(root)
  } else {
    const cached = cache.get(root)
    if (cached !== undefined && cached.signature === signature) {
      cache.delete(root)
      cache.set(root, cached)
      return cached.identity
    }
  }
  const identity = await resolveRepositoryIdentity(root)
  if (signature !== undefined) {
    cache.delete(root)
    cache.set(root, { signature, identity })
    if (cache.size > MAX_IDENTITY_CACHE) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) {
        cache.delete(oldest)
      }
    }
  }
  return identity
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

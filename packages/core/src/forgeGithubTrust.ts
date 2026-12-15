/** Repository collaborator permission lookup and short-TTL cache for GitHub review feedback. */
import { type GithubApi, replyRecord, replyString } from "./githubApi.ts"
import { boundedTtlCache } from "./hostRegistry.ts"
import { NOT_FOUND_STATUS } from "./httpAttempt.ts"
import { HttpRequestError } from "./httpRequestError.ts"
import { mapBounded } from "./sequential.ts"

/** The permissions that let a person push; GitHub answers `write` for its maintain role and `read` for triage. */
const WRITE_PERMISSIONS: ReadonlySet<string> = new Set(["admin", "write"])
/** Concurrent repository permission checks when judging feedback authors. */
const TRUST_CONCURRENCY = 4
/** Duration collaborator repository write permissions stay cached across polls (5 minutes). */
const TRUSTED_CACHE_TTL_MS = 300_000
/** Maximum number of repository collaborator permission entries kept in memory. */
const MAX_TRUSTED_CACHE_ENTRIES = 512

function trustedAuthorCache() {
  return boundedTtlCache<boolean>(
    "githubTrustedAuthors",
    MAX_TRUSTED_CACHE_ENTRIES,
    TRUSTED_CACHE_TTL_MS,
  )
}

/** Clear cached GitHub repository permission verdicts (intended for tests). */
function clearGithubTrustedAuthorsCache(): void {
  trustedAuthorCache().clear()
}

/**
 * Whether GitHub says `login` may write to the repository; an account it does not know may not.
 * @throws {HttpRequestError} When the lookup fails any other way or answers without a permission.
 */
async function mayWrite(
  api: GithubApi,
  login: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  let cacheKey: string | undefined
  if (api.cacheKey !== undefined) {
    cacheKey = `${api.cacheKey}\0${login}`
    const cached = trustedAuthorCache().get(cacheKey)
    if (cached !== undefined) {
      return cached
    }
  }
  const subject = `the repository permission of ${login}`
  let reply: unknown
  try {
    const path = `/collaborators/${encodeURIComponent(login)}/permission`
    reply = await api.send("GET", path, undefined, signal)
  } catch (error) {
    if (error instanceof HttpRequestError && error.status === NOT_FOUND_STATUS) {
      if (cacheKey !== undefined) {
        trustedAuthorCache().set(cacheKey, false)
      }
      return false
    }
    throw error
  }
  const record = replyRecord(reply, subject, "a permission")
  const allowed = WRITE_PERMISSIONS.has(replyString(record, "permission", subject, "a permission"))
  if (cacheKey !== undefined) {
    trustedAuthorCache().set(cacheKey, allowed)
  }
  return allowed
}

/** Those of `asked` whom GitHub says may write to the repository, looked up with bounded concurrency. */
async function trustedAuthors(
  api: GithubApi,
  asked: ReadonlySet<string>,
  signal: AbortSignal | undefined,
): Promise<ReadonlySet<string>> {
  const authors = [...asked]
  const bounds: { parent?: AbortSignal } = {}
  if (signal !== undefined) {
    bounds.parent = signal
  }
  const verdicts = await mapBounded(
    authors,
    TRUST_CONCURRENCY,
    (login, _index, bound) => mayWrite(api, login, bound),
    bounds,
  )
  return new Set(authors.filter((_, index) => verdicts[index]))
}

export { clearGithubTrustedAuthorsCache, trustedAuthors }

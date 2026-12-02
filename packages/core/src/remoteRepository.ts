/** The host and repository path a Git remote URL names. */
interface RemoteRepository {
  /** Lower-case, without a port or user. */
  readonly host: string
  /** `owner/name` or `group/subgroup/name`, without `.git` or surrounding slashes. */
  readonly path: string
}

/** URL schemes Git reaches a hosted repository through; `file` and every other scheme name no host. */
const HOSTED_SCHEMES = new Set(["http", "https", "ssh", "git", "git+ssh", "ssh+git"])
/** A scheme URL: `scheme://authority/path`. */
const SCHEME_URL = /^(?<scheme>[a-z][a-z0-9+.-]*):\/\/(?<rest>.*)$/iu
/** Git's scp-like form `[user@]host:path`, which has no slash before its first colon. */
const SCP_LIKE_URL = /^(?:[^@/:]+@)?(?<host>[^@/:]+):(?<path>.+)$/u
/** The suffix a bare repository's name conventionally carries. */
const GIT_SUFFIX = ".git"
/** The fewest path segments a hosted repository has: an owner and a name. */
const MIN_REPOSITORY_SEGMENTS = 2
/** Path segments that would name a different directory than the one spelled. */
const RELATIVE_SEGMENTS = new Set([".", ".."])

/** Hosts known to be one forge, by their lower-case name. */
const FORGE_HOSTS: ReadonlyMap<string, "github" | "gitlab"> = new Map([
  ["github.com", "github"],
  ["gitlab.com", "gitlab"],
])

/** The repository path of a URL's path part, or undefined when it names fewer than two plain segments. */
function repositoryPath(raw: string): string | undefined {
  let path = raw.replace(/^\/+|\/+$/gu, "")
  if (path.endsWith(GIT_SUFFIX)) {
    path = path.slice(0, -GIT_SUFFIX.length)
  }
  const segments = path.split("/")
  if (
    segments.length < MIN_REPOSITORY_SEGMENTS ||
    segments.some((segment) => segment === "" || RELATIVE_SEGMENTS.has(segment))
  ) {
    return undefined
  }
  return segments.join("/")
}

/** The repository a host and raw path name, or undefined when either is unusable. */
function repositoryAt(host: string, rawPath: string): RemoteRepository | undefined {
  const path = repositoryPath(rawPath)
  if (host === "" || path === undefined) {
    return undefined
  }
  return { host: host.toLowerCase(), path }
}

/** A `scheme://` URL's repository, read with the WHATWG parser so a user and port are dropped. */
function schemeRepository(url: string, scheme: string): RemoteRepository | undefined {
  if (!(HOSTED_SCHEMES.has(scheme.toLowerCase()) && URL.canParse(url))) {
    return undefined
  }
  const parsed = new URL(url)
  return repositoryAt(parsed.hostname, parsed.pathname)
}

/**
 * Parse a remote URL in any form Git accepts for a hosted repository (`https`, `http`, `ssh`,
 * `git` and the scp-like `user@host:path`), or undefined when it names none: a local path, a
 * `file://` URL, and a URL with fewer than two path segments name no hosted repository.
 */
function parseRemoteUrl(url: string): RemoteRepository | undefined {
  const scheme = SCHEME_URL.exec(url)?.groups
  if (scheme !== undefined) {
    return schemeRepository(url, scheme.scheme ?? "")
  }
  const scpLike = SCP_LIKE_URL.exec(url)?.groups
  if (scpLike === undefined) {
    return undefined
  }
  return repositoryAt(scpLike.host ?? "", scpLike.path ?? "")
}

/** The forge a host is known to be, or undefined: github.com is "github", gitlab.com is "gitlab". */
function forgeOfHost(host: string): "github" | "gitlab" | undefined {
  return FORGE_HOSTS.get(host.toLowerCase())
}

/** A scheme URL inside free text, up to the first space or quote. */
const URL_IN_TEXT = /[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]+/giu
/** Where a URL's query or fragment starts. */
const QUERY_OR_FRAGMENT = /[?#]/u
/** What stands in for a URL's user and password. */
const REDACTED_USER_INFO = "***"

/** One scheme URL with its user and password replaced and its query and fragment dropped. */
function redactedUrl(url: string): string {
  const authorityStart = url.indexOf("://") + "://".length
  const withoutQuery = url.split(QUERY_OR_FRAGMENT, 1)[0] ?? ""
  let authorityEnd = withoutQuery.indexOf("/", authorityStart)
  if (authorityEnd < 0) {
    authorityEnd = withoutQuery.length
  }
  const at = withoutQuery.lastIndexOf("@", authorityEnd)
  if (at < authorityStart) {
    return withoutQuery
  }
  return `${withoutQuery.slice(0, authorityStart)}${REDACTED_USER_INFO}${withoutQuery.slice(at)}`
}

/**
 * `text` with every scheme URL in it stripped of its user, password, query and fragment
 * (`https://***@host/path`), so a credential a remote URL embeds never reaches a message.
 */
function redactUrlCredentials(text: string): string {
  return text.replace(URL_IN_TEXT, (url) => redactedUrl(url))
}

export type { RemoteRepository }
export { forgeOfHost, parseRemoteUrl, redactUrlCredentials }

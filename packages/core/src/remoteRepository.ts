import type { ForgeKind } from "./types.ts"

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
const FORGE_HOSTS: ReadonlyMap<string, ForgeKind> = new Map([
  ["github.com", "github"],
  ["gitlab.com", "gitlab"],
  ["dev.azure.com", "azure"],
  ["ssh.dev.azure.com", "azure"],
])
/** The domain Azure DevOps' older organization addresses (`<organization>.visualstudio.com`) live under. */
const VISUAL_STUDIO_SUFFIX = ".visualstudio.com"
/** The host Azure DevOps Services' API is served from. */
const AZURE_API_HOST = "dev.azure.com"
/** The host Azure DevOps' older SSH remotes (`vs-ssh.visualstudio.com`) are served from. */
const VISUAL_STUDIO_SSH_HOST = "vs-ssh.visualstudio.com"
/** The first path segment of an Azure DevOps SSH remote: `v3/<organization>/<project>/<repository>`. */
const AZURE_SSH_VERSION = "v3"
/** The path segment that precedes the repository's name in an Azure DevOps address. */
const AZURE_GIT_SEGMENT = "_git"
/** The segments of an SSH remote, and of an https remote under `dev.azure.com`. */
const AZURE_SSH_SEGMENTS = 4
const AZURE_HTTPS_SEGMENTS = 4
/** The segments of an https remote under `<organization>.visualstudio.com`. */
const AZURE_LEGACY_SEGMENTS = 3
/** Where, in a remote's path segments, the `_git` marker stands, per address form. */
const AZURE_HTTPS_GIT_INDEX = 2
const AZURE_LEGACY_GIT_INDEX = 1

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

/**
 * The forge a host is known to be, or undefined: github.com is "github", gitlab.com is "gitlab", and
 * dev.azure.com, ssh.dev.azure.com and every `<organization>.visualstudio.com` are "azure".
 */
function forgeOfHost(host: string): ForgeKind | undefined {
  const name = host.toLowerCase()
  if (name.endsWith(VISUAL_STUDIO_SUFFIX) && name.length > VISUAL_STUDIO_SUFFIX.length) {
    return "azure"
  }
  return FORGE_HOSTS.get(name)
}

/** Where an Azure DevOps remote's repository is: its collection's API address, project and repository. */
interface AzureLocation {
  /** `https://dev.azure.com/<organization>`, or `https://<organization>.visualstudio.com`. */
  readonly apiUrl: string
  readonly project: string
  readonly repository: string
}

/** `segments` URL-decoded, or undefined when one is malformed or empty once decoded. */
function decodedSegments(segments: readonly string[]): string[] | undefined {
  try {
    const decoded = segments.map((segment) => decodeURIComponent(segment))
    if (decoded.some((segment) => segment.trim() === "")) {
      return undefined
    }
    return decoded
  } catch {
    return undefined
  }
}

/** The location of an SSH remote's `v3/<organization>/<project>/<repository>`, or undefined. */
function sshLocation(segments: readonly string[]): AzureLocation | undefined {
  const [version, organization, project, repository] = segments
  if (
    segments.length !== AZURE_SSH_SEGMENTS ||
    version !== AZURE_SSH_VERSION ||
    organization === undefined ||
    project === undefined ||
    repository === undefined
  ) {
    return undefined
  }
  return {
    apiUrl: `https://${AZURE_API_HOST}/${encodeURIComponent(organization)}`,
    project,
    repository,
  }
}

/** The location of an https remote's `<organization>/<project>/_git/<repository>` on dev.azure.com, or undefined. */
function httpsLocation(segments: readonly string[]): AzureLocation | undefined {
  const [organization, project, marker, repository] = segments
  if (
    segments.length !== AZURE_HTTPS_SEGMENTS ||
    segments[AZURE_HTTPS_GIT_INDEX] !== AZURE_GIT_SEGMENT ||
    organization === undefined ||
    project === undefined ||
    marker === undefined ||
    repository === undefined
  ) {
    return undefined
  }
  return {
    apiUrl: `https://${AZURE_API_HOST}/${encodeURIComponent(organization)}`,
    project,
    repository,
  }
}

/** The location of a `<project>/_git/<repository>` path under `<organization>.visualstudio.com`, or undefined. */
function legacyLocation(host: string, segments: readonly string[]): AzureLocation | undefined {
  const [project, marker, repository] = segments
  if (
    segments.length !== AZURE_LEGACY_SEGMENTS ||
    segments[AZURE_LEGACY_GIT_INDEX] !== AZURE_GIT_SEGMENT ||
    project === undefined ||
    marker === undefined ||
    repository === undefined
  ) {
    return undefined
  }
  return { apiUrl: `https://${host}`, project, repository }
}

/**
 * Where an Azure DevOps Services remote's repository is, from the address forms it has: https under
 * dev.azure.com or `<organization>.visualstudio.com`, and SSH under ssh.dev.azure.com or
 * vs-ssh.visualstudio.com. A server a company hosts, whose collection path cannot be told from its
 * address alone, is undefined: its settings name the location.
 */
function azureLocation(remote: RemoteRepository): AzureLocation | undefined {
  const segments = decodedSegments(remote.path.split("/"))
  if (segments === undefined) {
    return undefined
  }
  if (remote.host === "ssh.dev.azure.com" || remote.host === VISUAL_STUDIO_SSH_HOST) {
    return sshLocation(segments)
  }
  if (remote.host === AZURE_API_HOST) {
    return httpsLocation(segments)
  }
  if (remote.host.endsWith(VISUAL_STUDIO_SUFFIX)) {
    return legacyLocation(remote.host, segments)
  }
  return undefined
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

export type { AzureLocation, RemoteRepository }
export { azureLocation, forgeOfHost, parseRemoteUrl, redactUrlCredentials }

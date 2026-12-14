/**
 * The Seatbelt profile of a role's sandboxed shell (macOS), as pure text. Seatbelt has no mount or process
 * namespace: the profile allows everything, then denies by path and by operation, and its last matching
 * rule decides. A denied path is refused ("Operation not permitted"), never shown empty. Seatbelt matches
 * the real path of a file, so every path given here must be canonical (`/private/tmp`, not `/tmp`).
 */
import { hostConfigurationPattern } from "./hostConfigurationPaths.ts"
import { ancestorsInside } from "./roleConfinementScope.ts"

/** One write rule of a view: `path` and everything under it is writable, or read-only again. */
interface SeatbeltWriteRule {
  readonly path: string
  readonly writable: boolean
}

/** A sandbox view as Seatbelt enforces it. Every path is absolute and canonical. */
interface SeatbeltView {
  /** Roots the shell neither reads, runs nor connects to, except what `exposed` names inside them. */
  readonly hidden: readonly string[]
  /** Trees and files the shell reads again inside a hidden root. */
  readonly exposed: readonly string[]
  /** What the shell writes, in order: nothing is writable but what these rules allow, and a later rule wins. */
  readonly writes: readonly SeatbeltWriteRule[]
  /** Protected paths: unreadable and unwritable wherever they lie, even inside an exposed or writable tree. */
  readonly masks: readonly string[]
  /** Case-folded regex patterns denying writes to held Git paths on case-insensitive volumes. */
  readonly heldPatterns?: readonly string[]
  /** Roots where host-configuration filenames are refused; defaults to all writable roots. */
  readonly hostConfigurationRoots?: readonly string[]
}

/** Code points below this one are control characters, which no profile string may hold. */
const FIRST_PRINTABLE_CODE_POINT = 0x20
/** The DEL control character. */
const DELETE_CODE_POINT = 0x7f

/**
 * The shell cannot signal or inspect a process outside its own sandbox, nor read one's arguments and
 * environment: `kern.procargs2` and the other `kern.proc` tables answer only for its own processes, and the
 * process list service `pgrep` and `top` read is unreachable.
 */
const PROCESS_RULES: readonly string[] = [
  "(deny signal)",
  "(allow signal (target same-sandbox))",
  "(deny process-info*)",
  "(allow process-info* (target same-sandbox))",
  '(deny sysctl-read (sysctl-name-prefix "kern.proc"))',
  '(deny mach-lookup (global-name "com.apple.sysmond"))',
]

/**
 * The services that hand out the person's secrets or act outside the sandbox: the keychain (securityd and
 * its agent, which `security` and every keychain API reach), smart card tokens and the pasteboard. Opening a
 * file or an application through Launch Services and sending an Apple event are denied too, since both make
 * a process outside the sandbox act for the shell. So does the preferences daemon, which reads and writes a
 * named domain's file for its caller: with both preference operations denied it answers only for a file the
 * view itself reads or writes. Certificate trust (`trustd`) stays reachable, so TLS works.
 */
const SERVICE_RULES: readonly string[] = [
  `(deny mach-lookup ${[
    "com.apple.SecurityServer",
    "com.apple.securityd.xpc",
    "com.apple.securityd.general",
    "com.apple.securityd.ckks",
    "com.apple.securityd.sos",
    "com.apple.securityd.aps",
    "com.apple.security.octagon",
    "com.apple.security.kcsharing",
    "com.apple.security.escrow-update",
    "com.apple.security.agent",
    "com.apple.ctkd.token-client",
    "com.apple.pasteboard.1",
  ]
    .map((name) => `(global-name "${name}")`)
    .join(" ")})`,
  "(deny lsopen)",
  "(deny appleevent-send)",
  "(deny user-preference-read)",
  "(deny user-preference-write)",
]

/**
 * No terminal device is opened or driven: a shell that could `ioctl` the person's terminal could type into
 * it. Descriptors the shell inherits stay usable for reading and writing.
 */
const TERMINAL_RULES: readonly string[] = [
  '(deny file-read-data file-write-data file-ioctl (regex #"^/dev/tty"))',
]

/** The device nodes a shell writes although nothing else outside its trees is writable. */
const WRITABLE_DEVICES =
  '(literal "/dev/null") (literal "/dev/zero") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/dtracehelper") (regex #"^/dev/fd/[0-9]+$")'

/**
 * The cache Apple's developer tool shims (`git`, `cc`, `make` in `/usr/bin`) read under the per-user
 * temporary directory, which a checkout-only view hides: readable, so each call is not answered with two
 * errors, and never writable, since a rewritten cache would redirect the host's own tools.
 */
const DEVELOPER_TOOL_CACHE = '(regex #"^/private/var/folders/[^/]+/[^/]+/T/xcrun_db")'

/** Whether `path` can be written into a profile: absolute, and free of control characters. */
function expressible(path: string): boolean {
  return (
    path.startsWith("/") &&
    ![...path].some((character) => {
      const point = character.codePointAt(0) ?? 0
      return point < FIRST_PRINTABLE_CODE_POINT || point === DELETE_CODE_POINT
    })
  )
}

/**
 * `path` as a profile string.
 * @throws {Error} When the path is relative or holds a control character (a newline, a NUL), which a profile
 * cannot name safely: the command is then never built, so it never runs outside its sandbox.
 */
function profileString(path: string): string {
  if (!expressible(path)) {
    throw new Error(
      `the path ${JSON.stringify(path)} cannot be named in a macOS sandbox profile, because it is relative or holds a control character, so no sandboxed shell was built; rename or remove that path`,
    )
  }
  return `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
}

/** The filter matching each of `paths` and everything under it. */
function subpaths(paths: readonly string[]): string {
  return paths.map((path) => `(subpath ${profileString(path)})`).join(" ")
}

/** The filter matching each of `paths` itself, and nothing under it. */
function literals(paths: readonly string[]): string {
  return paths.map((path) => `(literal ${profileString(path)})`).join(" ")
}

/**
 * The directories above the exposed paths that lie inside a hidden root: their own metadata stays readable,
 * so the shell can resolve the path of its checkout, and nothing else of them is.
 */
function exposedAncestors(view: SeatbeltView): string[] {
  return [...new Set(view.exposed.flatMap((path) => ancestorsInside(path, view.hidden)))]
}

/** The rules hiding each hidden root and showing the exposed paths inside them again. */
function hiddenRules(view: SeatbeltView): string[] {
  if (view.hidden.length === 0) {
    return []
  }
  const hidden = subpaths(view.hidden)
  const rules = [
    `(deny file-read* process-exec* ${hidden})`,
    `(deny network-outbound (remote unix-socket ${hidden}))`,
    `(allow file-read* ${DEVELOPER_TOOL_CACHE})`,
  ]
  const ancestors = exposedAncestors(view)
  if (ancestors.length > 0) {
    rules.push(`(allow file-read-metadata ${literals(ancestors)})`)
  }
  if (view.exposed.length > 0) {
    const exposed = subpaths(view.exposed)
    rules.push(
      `(allow file-read* process-exec* ${exposed})`,
      `(allow network-outbound (remote unix-socket ${exposed}))`,
    )
  }
  return rules
}

/** The rules that leave nothing writable but the device nodes and what the view's write rules allow. */
function writeRules(view: SeatbeltView): string[] {
  return [
    "(deny file-write*)",
    `(allow file-write* ${WRITABLE_DEVICES})`,
    ...view.writes.map(({ path, writable }) => {
      if (writable) {
        return `(allow file-write* ${subpaths([path])})`
      }
      return `(deny file-write* ${subpaths([path])})`
    }),
  ]
}

/**
 * The directories that may be neither renamed nor removed: each writable tree's own root, and each directory
 * inside a writable tree above a read-only path or a mask. A rule names a path, not a file, so a directory
 * moved elsewhere would take what it holds out from under its rule: a mask would be read at its new path, and
 * a read-only program rewritten there and moved back. A writable root that could be removed could be replaced
 * by a link, which would send the host into another tree.
 */
function pinnedDirectories(view: SeatbeltView): string[] {
  const writable = view.writes.filter((rule) => rule.writable).map((rule) => rule.path)
  const guarded = [
    ...view.writes.filter((rule) => !rule.writable).map((rule) => rule.path),
    ...view.masks,
  ]
  return [...new Set([...writable, ...guarded.flatMap((path) => ancestorsInside(path, writable))])]
}

/** The rule keeping the pinned directories in place. It follows the write rules, so none of them undoes it. */
function pinRules(view: SeatbeltView): string[] {
  const pinned = pinnedDirectories(view)
  if (pinned.length === 0) {
    return []
  }
  return [`(deny file-write-unlink ${literals(pinned)})`]
}

/**
 * The rule refusing every write to a path inside a writable tree that has a segment equal to a declared host
 * configuration name (hostConfigurationPaths.ts), whether the path exists or not: a rule names a path, so it
 * holds a name no file has yet. It follows the write rules, so none of them undoes it.
 */
function hostConfigurationRules(view: SeatbeltView): string[] {
  const roots = [
    ...new Set(
      view.hostConfigurationRoots ??
        view.writes.filter((rule) => rule.writable).map((rule) => rule.path),
    ),
  ]
  const rules: string[] = []
  if (roots.length > 0) {
    const patterns = roots.map((root) => `(regex #"${hostConfigurationPattern(root)}")`)
    rules.push(`(deny file-write* ${patterns.join(" ")})`)
  }
  if (view.heldPatterns !== undefined && view.heldPatterns.length > 0) {
    const patterns = view.heldPatterns.map((pattern) => `(regex #"${pattern}")`)
    rules.push(`(deny file-write* ${patterns.join(" ")})`)
  }
  return rules
}

/** The rules of the masks, which come last so that no earlier rule shows a protected path. */
function maskRules(view: SeatbeltView): string[] {
  if (view.masks.length === 0) {
    return []
  }
  const masks = subpaths(view.masks)
  return [
    `(deny file-read* file-write* process-exec* ${masks})`,
    `(deny network-outbound (remote unix-socket ${masks}))`,
  ]
}

/**
 * The profile of `view`, on one line. Its network is not isolated, as on Linux.
 * @throws {Error} When a path of the view cannot be named in a profile (see {@link profileString}).
 */
function seatbeltProfile(view: SeatbeltView): string {
  return [
    "(version 1)",
    "(allow default)",
    ...PROCESS_RULES,
    ...SERVICE_RULES,
    ...TERMINAL_RULES,
    ...hiddenRules(view),
    ...writeRules(view),
    ...pinRules(view),
    ...hostConfigurationRules(view),
    ...maskRules(view),
  ].join(" ")
}

export type { SeatbeltView, SeatbeltWriteRule }
export { seatbeltProfile }

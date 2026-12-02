/**
 * Where makina refuses to work instead of failing later in an obscure way: on a system it does not
 * run on, and in a repository on a Windows drive mounted into WSL. A Windows drive keeps no Unix
 * file permissions, so the private state a run writes there would be readable by anything that
 * reads the drive, and every Git command on it crosses to Windows and back.
 */
import { readBoundedStateFile } from "./fsBoundedRead.ts"
import { canonicalPath } from "./fsCanonicalPath.ts"
import { type HostPlatform, hostPlatform } from "./hostPlatform.ts"
import { inPathTree } from "./planPaths.ts"

/** The mount table a Linux kernel serves this process: a file, where `/proc/mounts` is a link to it. */
const MOUNT_TABLE = "/proc/self/mounts"
/** Bound on the mount table read; a longer one is read as unknown. */
const MAX_MOUNT_TABLE_BYTES = 1_048_576
/** The filesystem types WSL mounts a Windows drive with: `9p` under WSL 2, `drvfs` under WSL 1. */
const WINDOWS_DRIVE_TYPES: ReadonlySet<string> = new Set(["9p", "drvfs"])
/** An octal escape of a mount table field, which writes a space as `\040`. */
const MOUNT_ESCAPE = /\\(?<code>[0-7]{3})/gu
const OCTAL = 8
/** The fields of a mount table line: the device, the mount point, the type, then the options. */
const MOUNT_POINT_FIELD = 1
const MOUNT_TYPE_FIELD = 2

const WINDOWS_REFUSAL =
  "refused: makina does not run on Windows itself, because its sandbox, its process control and its private files need Linux or macOS — install WSL 2 (wsl --install), then run OpenCode or Claude Code inside it with the repository in the Linux filesystem"

const OTHER_SYSTEM_REFUSAL =
  "refused: makina runs on Linux, on macOS and on Windows under WSL 2, and this system is none of them"

/** One mounted filesystem: where it is mounted and its type. */
interface Mount {
  readonly point: string
  readonly type: string
}

/** The refusal makina gives on `platform`, or undefined when it runs there. */
function unsupportedHostRefusal(platform: HostPlatform = hostPlatform()): string | undefined {
  if (platform === "windows") {
    return WINDOWS_REFUSAL
  }
  if (platform === "other") {
    return OTHER_SYSTEM_REFUSAL
  }
  return undefined
}

/** A mount table field with its octal escapes read back. */
function unescapedField(field: string): string {
  return field.replace(MOUNT_ESCAPE, (_match, code: string) =>
    String.fromCharCode(Number.parseInt(code, OCTAL)),
  )
}

/** The mounts a mount table text names; a line without a mount point and a type names none. */
function mountsOf(table: string): Mount[] {
  return table.split("\n").flatMap((line): Mount[] => {
    const fields = line.split(" ")
    const point = fields[MOUNT_POINT_FIELD]
    const type = fields[MOUNT_TYPE_FIELD]
    if (point === undefined || type === undefined) {
      return []
    }
    return [{ point: unescapedField(point), type }]
  })
}

/**
 * The mount `path` lies on: the one with the longest mount point that holds it. A later line wins
 * a tie, as a later mount covers an earlier one at the same point.
 */
function mountOf(path: string, mounts: readonly Mount[]): Mount | undefined {
  let found: Mount | undefined
  for (const mount of mounts) {
    if (inPathTree(path, mount.point) && (found?.point.length ?? -1) <= mount.point.length) {
      found = mount
    }
  }
  return found
}

/**
 * The refusal for a repository at the canonical `path` when the mount table text `table` puts it
 * on a Windows drive, or undefined when it lies in the Linux filesystem.
 */
function windowsDriveRefusal(path: string, table: string): string | undefined {
  const mount = mountOf(path, mountsOf(table))
  if (mount === undefined || !WINDOWS_DRIVE_TYPES.has(mount.type)) {
    return undefined
  }
  return `refused: ${path} is on a Windows drive mounted into WSL (${mount.point}), which keeps no file permissions, so a run's private state would not be private there, and where Git is slow — clone the repository into the Linux filesystem (for example under ~/) and run makina there`
}

/**
 * The refusal for working in the repository at `root` on this system, or undefined when makina
 * works there: the system must be one makina runs on, and under WSL the repository must not lie on
 * a Windows drive. A mount table that cannot be read under WSL refuses too, since the drive the
 * repository lies on is then unknown.
 */
async function hostRefusal(
  root: string,
  platform: HostPlatform = hostPlatform(),
  mountTable: string = MOUNT_TABLE,
): Promise<string | undefined> {
  const unsupported = unsupportedHostRefusal(platform)
  if (unsupported !== undefined || platform !== "wsl") {
    return unsupported
  }
  const table = await readBoundedStateFile(mountTable, MAX_MOUNT_TABLE_BYTES)
  if (table === undefined) {
    return `refused: ${mountTable} could not be read, so makina cannot tell whether ${root} lies on a Windows drive, where it does not work`
  }
  return windowsDriveRefusal(await canonicalPath(root), table)
}

export { hostRefusal, unsupportedHostRefusal, windowsDriveRefusal }

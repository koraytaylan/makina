/**
 * What the command line's own manifest declares: makina's version and the oldest Bun it runs on. The launcher
 * (`bin/makina.mjs`) reads the same manifest, so the version a release names is declared once.
 */
import { join } from "node:path"
import { refusalOf } from "@makina/core/errorMessage.ts"
import { readBoundedStateFile } from "@makina/core/fsBoundedRead.ts"
import { parseJsonText } from "@makina/core/jsonSpans.ts"
import { isPlainRecord } from "@makina/core/record.ts"

/** The command line's manifest, beside its `src`. */
const CLI_MANIFEST = join(import.meta.dir, "..", "package.json")
/** Byte bound for the manifest read. */
const MAX_CLI_MANIFEST_BYTES = 65_536
/** How the manifest states the oldest Bun: `>=` and a version. */
const MINIMUM_RANGE = /^>=\s*(?<version>\d+(?:\.\d+)*)$/u

/** makina's version and the oldest Bun version it runs on. */
interface CliManifest {
  readonly version: string
  readonly minimumBun: string
}

/**
 * Reads the command line's manifest at `path`.
 * @throws {Error} A refusal naming the manifest when it declares no version or no `engines.bun` of the form `>=x.y.z`.
 */
async function readCliManifest(path: string = CLI_MANIFEST): Promise<CliManifest> {
  const manifest = parseJsonText((await readBoundedStateFile(path, MAX_CLI_MANIFEST_BYTES)) ?? "")
  const engines = isPlainRecord(manifest) && manifest.engines
  const bun = isPlainRecord(engines) && typeof engines.bun === "string" && engines.bun
  const minimumBun = (bun && MINIMUM_RANGE.exec(bun)?.groups?.version) || undefined
  if (!(isPlainRecord(manifest) && typeof manifest.version === "string" && minimumBun)) {
    throw new Error(
      refusalOf(
        `${path} declares no version or no engines.bun of the form >=x.y.z; reinstall makina`,
      ),
    )
  }
  return { version: manifest.version, minimumBun }
}

/** Whether the dotted version `version` is `minimum` or later, compared number by number, any pre-release tag aside. */
function versionAtLeast(version: string, minimum: string): boolean {
  const [release = ""] = version.split("-")
  const have = release.split(".").map(Number)
  const need = minimum.split(".").map(Number)
  const differing = need.findIndex((part, index) => (have[index] ?? 0) !== part)
  return differing === -1 || (have[differing] ?? 0) > (need[differing] ?? 0)
}

/** Commands that require a supported Bun version before doing work; `doctor` inspects old versions itself. */
const BUN_GUARDED_COMMANDS = new Set(["install", "update", "uninstall", "auth"])

/** Refuses when `found` is older than `minimum`. */
function requireSupportedBun(minimum: string, found: string = Bun.version): void {
  if (!versionAtLeast(found, minimum)) {
    throw new Error(
      refusalOf(
        `makina runs on Bun ${minimum} or later, and the bun on PATH is ${found}; upgrade it (bun upgrade, or see https://bun.sh), then run makina again.`,
      ),
    )
  }
}

export type { CliManifest }
export { BUN_GUARDED_COMMANDS, readCliManifest, requireSupportedBun, versionAtLeast }

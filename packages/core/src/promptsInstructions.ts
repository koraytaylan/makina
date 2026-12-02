import { basename, dirname, join, relative } from "node:path"
import { pathPresent } from "./fsPath.ts"
import { canonicalTouch, GLOB_CHARACTER_PATTERN, REPOSITORY_ROOT } from "./touchClaims.ts"

/**
 * The literal leading part of a touches claim: canonicalized, then cut before
 * the first segment holding a glob character, so `src/ui/**` and `src/ui/`
 * both yield `src/ui` and a claim that begins with a glob yields the root.
 */
function literalClaimPrefix(claim: string): string {
  const segments = canonicalTouch(claim).split("/")
  const globAt = segments.findIndex((segment) => GLOB_CHARACTER_PATTERN.test(segment))
  let literal: string[]
  if (globAt === -1) {
    literal = segments
  } else {
    literal = segments.slice(0, globAt)
  }
  if (literal.length === 0) {
    return REPOSITORY_ROOT
  }
  return literal.join("/")
}

/** Instruction and reference paths discovered for the files a worker is expected to touch. */
export interface InstructionFiles {
  /** AGENTS.md / CONTRIBUTING.md paths to obey, absolute. */
  agreements: string[]
  /** README.md files on the ancestor path — named, not inlined. */
  readmes: string[]
}

/**
 * Collect the instruction files on the ancestor path of the given repository
 * files, per the factory contract: AGENTS.md / CONTRIBUTING.md are read by the
 * workers; README.md files are named only. Only a provably missing file is
 * skipped, so an unreadable directory never silently drops binding instructions.
 * @throws {Error} A stat failure other than a missing path, such as EACCES.
 */
export async function collectInstructionFiles(
  root: string,
  paths: string[],
): Promise<InstructionFiles> {
  const dirs = new Set<string>([root])
  for (const path of paths) {
    const start = literalClaimPrefix(path)
    if (start !== REPOSITORY_ROOT) {
      // Start at the claim itself: a directory claim governs by its own
      // instructions, and a file claim's `<file>/AGENTS.md` probe is simply absent.
      let dir = join(root, start)
      while (dir !== root) {
        dirs.add(dir)
        const parent = dirname(dir)
        if (parent === dir) {
          break
        }
        dir = parent
      }
    }
  }
  const candidates = [...dirs].flatMap((dir) => {
    const dirCandidates = [join(dir, "AGENTS.md"), join(dir, "CONTRIBUTING.md")]
    if (dir !== root) {
      dirCandidates.push(join(dir, "README.md"))
    }
    return dirCandidates
  })
  const present = (
    await Promise.all(
      candidates.map(async (path) => {
        if (await pathPresent(path)) {
          return [path]
        }
        return []
      }),
    )
  )
    .flat()
    .sort()
  return {
    agreements: present.filter((path) => basename(path) !== "README.md"),
    readmes: present.filter((path) => basename(path) === "README.md"),
  }
}

/** Render required instruction paths and optional README references without reading their bodies. */
export function instructionBlock(files: InstructionFiles, root: string): string {
  const show = (path: string) => relative(root, path) || path
  const lines: string[] = []
  if (files.agreements.length > 0) {
    lines.push("Read and obey these instruction files (absolute paths):")
    for (const path of files.agreements) {
      lines.push(`- ${path}`)
    }
  }
  if (files.readmes.length > 0) {
    lines.push(
      `These README.md files exist on the path (named for reference, do not read unless needed): ${files.readmes.map(show).join(", ")}`,
    )
  }
  return lines.join("\n")
}

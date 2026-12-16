/**
 * Where a snapshot's files come from. A checkout's snapshot is the export of its committed `HEAD`, named by that
 * commit, whose dependencies are linked from the checkout's own; a release's is copied from the unpacked package
 * (see releaseSource.ts).
 */
import { join } from "node:path"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { runShell } from "@makina/core/runShell.ts"
import { linkSnapshotDependencies } from "./snapshotDependencies.ts"

/** The snapshot an install builds: its directory name under the snapshot home, and how its files are written. */
interface SnapshotSource {
  /** The snapshot's directory name: a commit, or a release's version and digest. */
  readonly name: () => Promise<string>
  /**
   * Writes every file the snapshot loads, its dependencies among them, into the marked staging directory `staging`, which
   * becomes the snapshot `name` only once this resolved; a rejection leaves the staging directory to be removed.
   */
  readonly fill: (staging: string, name: string) => Promise<void>
}

/** Name of the Git archive a checkout's snapshot is extracted from. */
const ARCHIVE_NAME = "snapshot.tar"

/**
 * The snapshot of `repository`'s committed `HEAD`: exported from Git rather than copied from the working tree, so an
 * uncommitted edit never reaches it, with its own `node_modules` directory whose dependencies are the checkout's,
 * linked, never copied (see linkSnapshotDependencies, which refuses a checkout with no installed workspace).
 */
function checkoutSource(repository: string): SnapshotSource {
  return {
    name: () => revParse(repository, "HEAD"),
    fill: async (staging, commit) => {
      const archive = join(staging, ARCHIVE_NAME)
      await gitOk(repository, ["archive", "--format=tar", `--output=${archive}`, commit])
      const extracted = await runShell(staging, `tar -xf ${ARCHIVE_NAME} && rm ${ARCHIVE_NAME}`)
      if (extracted.code !== 0) {
        throw new Error(`could not extract the ${commit} snapshot: ${extracted.output}`)
      }
      await linkSnapshotDependencies(repository, staging)
    },
  }
}

export type { SnapshotSource }
export { checkoutSource }

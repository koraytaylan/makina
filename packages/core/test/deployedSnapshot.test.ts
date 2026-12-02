/** The notice a session gets when the makina snapshot it loaded is no longer the deployed one. */
import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import {
  CURRENT_CLAUDE_SNAPSHOT,
  CURRENT_SNAPSHOT,
  supersededSnapshotNotice,
} from "../src/deployedSnapshot.ts"
import { scratchDirectories } from "./execution.ts"

/** Length of the full commit id a snapshot directory is named by. */
const COMMIT_LENGTH = 40
/** Length of the short commit id a notice names. */
const SHORT_LENGTH = 10
const LOADED = "a".repeat(COMMIT_LENGTH)
const DEPLOYED = "b".repeat(COMMIT_LENGTH)
const scratchHome = scratchDirectories("makina-snapshot-home-")

/** The core package's sources in a snapshot. */
const CORE_SOURCE = join("packages", "core", "src")

/** Two snapshots installed from releases: the same version, different contents. */
const DIGEST_LENGTH = 16
const LOADED_RELEASE = `0.1.0-${"1".repeat(DIGEST_LENGTH)}`
const DEPLOYED_RELEASE = `0.1.0-${"2".repeat(DIGEST_LENGTH)}`

/** A snapshot home holding the loaded snapshot's core sources, and the module path a process loaded from it. */
async function snapshotHome(loaded: string = LOADED): Promise<{ home: string; module: string }> {
  const home = await scratchHome()
  await mkdir(join(home, loaded, CORE_SOURCE), { recursive: true })
  return { home, module: join(home, loaded, CORE_SOURCE, "deployedSnapshot.ts") }
}

/** Write the pointer file `pointer` of `home` so it names the snapshot `name` there. */
function point(home: string, pointer: string, name: string): Promise<void> {
  return writeFile(join(home, pointer), `${pathToFileURL(join(home, name)).href}\n`)
}

test("a session whose snapshot a later deploy replaced is told which versions and what to do", async () => {
  const { home, module } = await snapshotHome()
  await writeFile(join(home, CURRENT_SNAPSHOT), `${pathToFileURL(join(home, DEPLOYED)).href}\n`)
  const notice = await supersededSnapshotNotice(module)
  expect(notice).toContain(`This session runs makina ${LOADED.slice(0, SHORT_LENGTH)}`)
  expect(notice).toContain(`but makina ${DEPLOYED.slice(0, SHORT_LENGTH)} is deployed now`)
  expect(notice).toContain("Start a new session to run the deployed version.")
})

test("a session told to load the checkout instead is named that checkout", async () => {
  const { home, module } = await snapshotHome()
  await writeFile(join(home, CURRENT_SNAPSHOT), `${pathToFileURL("/work/makina/src").href}\n`)
  expect(await supersededSnapshotNotice(module)).toContain("but /work/makina/src is deployed now")
})

test("the deployed snapshot, a checkout and an absent or unreadable pointer give no notice", async () => {
  const { home, module } = await snapshotHome()
  expect(await supersededSnapshotNotice(module)).toBeUndefined()
  await writeFile(join(home, CURRENT_SNAPSHOT), `${pathToFileURL(join(home, LOADED)).href}\n`)
  expect(await supersededSnapshotNotice(module)).toBeUndefined()
  await writeFile(join(home, CURRENT_SNAPSHOT), "not a file url\n")
  expect(await supersededSnapshotNotice(module)).toBeUndefined()
  await writeFile(join(home, CURRENT_SNAPSHOT), "https://example.invalid/snapshot\n")
  expect(await supersededSnapshotNotice(module)).toBeUndefined()
  // This test process loads the checkout, whose edits are live.
  expect(await supersededSnapshotNotice()).toBeUndefined()
})

test("a snapshot installed from a release is named whole, since two installs can share a version", async () => {
  const { home, module } = await snapshotHome(LOADED_RELEASE)
  await point(home, CURRENT_CLAUDE_SNAPSHOT, DEPLOYED_RELEASE)
  const notice = await supersededSnapshotNotice(module)
  expect(notice).toContain(`This session runs makina ${LOADED_RELEASE}`)
  expect(notice).toContain(`but makina ${DEPLOYED_RELEASE} is deployed now`)
})

test("a snapshot either host is installed to load is not superseded by the other host's install", async () => {
  const { home, module } = await snapshotHome()
  await point(home, CURRENT_SNAPSHOT, DEPLOYED)
  await point(home, CURRENT_CLAUDE_SNAPSHOT, LOADED)
  expect(await supersededSnapshotNotice(module)).toBeUndefined()
  await point(home, CURRENT_SNAPSHOT, LOADED)
  await point(home, CURRENT_CLAUDE_SNAPSHOT, DEPLOYED)
  expect(await supersededSnapshotNotice(module)).toBeUndefined()
})

test("a snapshot neither host loads any more is told every version installed now, each once", async () => {
  const { home, module } = await snapshotHome()
  await point(home, CURRENT_SNAPSHOT, DEPLOYED)
  await point(home, CURRENT_CLAUDE_SNAPSHOT, DEPLOYED_RELEASE)
  expect(await supersededSnapshotNotice(module)).toContain(
    `but makina ${DEPLOYED.slice(0, SHORT_LENGTH)} and makina ${DEPLOYED_RELEASE} are deployed now`,
  )
  await point(home, CURRENT_CLAUDE_SNAPSHOT, DEPLOYED)
  expect(await supersededSnapshotNotice(module)).toContain(
    `but makina ${DEPLOYED.slice(0, SHORT_LENGTH)} is deployed now`,
  )
})

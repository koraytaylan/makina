/** The journal's opening where a reading of its checkout cannot be made. */
import { afterEach, expect, test } from "bun:test"
import { join } from "node:path"
import { PATH_KEY } from "../src/externalKeys.ts"
import { registryKey } from "../src/hostRegistry.ts"
import { journalEvent, unregisterJournal } from "../src/journal.ts"
import { journalRoot, openJournal } from "../src/journalOpen.ts"
import { repoKey } from "../src/stateHome.ts"
import { withEnv, withStateHome } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { journalOfType } from "./journalFixture.ts"

const scratch = scratchDirectories("makina-journal-open-")

/** The journals other tests of this process left loaded, put back after a test that needs none. */
const globals = globalThis as unknown as Record<symbol, unknown>
const JOURNALS = registryKey("journal")
const loaded = globals[JOURNALS]
afterEach(() => {
  globals[JOURNALS] = loaded
})

test("a journal opens under its directory's own key where Git cannot run, and takes an entry", async () => {
  const root = await scratch()
  const withoutGit = await scratch()
  delete globals[JOURNALS]
  await withStateHome("journal-open-state-", () =>
    withEnv({ [PATH_KEY]: withoutGit }, async () => {
      const journal = await openJournal(root)
      journalEvent("loaded")
      unregisterJournal(journal)
      expect(journal.directory).toStartWith(join(journalRoot(), repoKey(root)))
      const [opening] = await journalOfType(journal.directory, "journal")
      expect(opening?.git).toStartWith("unavailable: ")
      expect(await journalOfType(journal.directory, "loaded")).toHaveLength(1)
    }),
  )
})

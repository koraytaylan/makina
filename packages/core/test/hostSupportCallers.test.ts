/** The places that ask hostSupport.ts before they touch a repository: run admission and initialization. */
import { afterEach, expect, spyOn, test } from "bun:test"
import { readdir } from "node:fs/promises"
import { repositoryRefusal } from "../src/feasibilityAdmission.ts"
import { initializeMakina } from "../src/init.ts"
import { scratchDirectories } from "./execution.ts"

const fixture = scratchDirectories("makina-host-support-callers-")

/** The module the callers ask, held as a namespace so a test can replace its answer. */
const hostSupport = await import("../src/hostSupport.ts")

const DRIVE_REFUSAL = "refused: the repository is on a Windows drive"

function refuseHost() {
  return spyOn(hostSupport, "hostRefusal").mockResolvedValue(DRIVE_REFUSAL)
}

afterEach(() => {
  spyOn(hostSupport, "hostRefusal").mockRestore()
})

test("a run is refused on the system's refusal before the repository is looked at", async () => {
  const directory = await fixture()
  const asked = refuseHost()
  // The directory is no Git repository, which the next check would refuse in its own words.
  expect(await repositoryRefusal(directory, {} as never, {} as never)).toBe(DRIVE_REFUSAL)
  expect(asked.mock.calls).toEqual([[directory]])
})

test("initialization is refused on the system's refusal and creates nothing", async () => {
  const directory = await fixture()
  refuseHost()
  await expect(initializeMakina(directory, "project", "direct")).rejects.toThrow(DRIVE_REFUSAL)
  expect(await readdir(directory)).toEqual([])
})

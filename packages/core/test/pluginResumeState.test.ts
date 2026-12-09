/** Which failed resumes keep their marker for a later load. */
import { expect, test } from "bun:test"
import { InvalidCheckpointError } from "../src/invalidCheckpointError.ts"
import { isRetainableRefusal } from "../src/pluginResumeState.ts"

test("a refusal keeps a resume's marker unless it is the run's invalid checkpoint, thrown as it is or carried as a cause", () => {
  const invalid = new InvalidCheckpointError(
    "refused: invalid factory checkpoint at state.json: bad",
  )
  expect(isRetainableRefusal(new Error("refused: the plan is not published"))).toBe(true)
  const unreadable = new Error("refused: the settings cannot be read", {
    cause: new Error("EACCES: permission denied"),
  })
  expect(isRetainableRefusal(unreadable)).toBe(true)
  expect(isRetainableRefusal(new Error("model catalog lookup failed"))).toBe(false)
  expect(isRetainableRefusal(invalid)).toBe(false)
  // The same failure carried as a cause is classified the same, whatever its wrapper says.
  for (const message of ["refused: the saved run cannot be read", invalid.message]) {
    expect(isRetainableRefusal(new Error(message, { cause: invalid }))).toBe(false)
  }
})

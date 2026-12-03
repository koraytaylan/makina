import { expect, test } from "bun:test"
import { refuseUnusableUrl, unmatchedRemotes } from "../src/remoteUrlGuard.ts"

test("every configured remote's URLs are emptied for one invocation, whatever dots its name holds", () => {
  expect(unmatchedRemotes([])).toEqual([])
  expect(unmatchedRemotes(["origin", "my.fork"])).toEqual([
    "-c",
    "remote.origin.url=",
    "-c",
    "remote.origin.pushurl=",
    "-c",
    "remote.my.fork.url=",
    "-c",
    "remote.my.fork.pushurl=",
  ])
})

test("a remote whose name holds = is refused by name, since a -c setting could not address it", () => {
  expect(() => unmatchedRemotes(["origin", "a=b"])).toThrow(
    'refused: the remote named a=b has "=" in its name',
  )
})

test("a URL that is empty, starts with - or is a configured remote's name is refused, and any other is not", () => {
  expect(() => refuseUnusableUrl("", ["origin"])).toThrow("refused: the remote URL is empty")
  expect(() => refuseUnusableUrl("--upload-pack=x", ["origin"])).toThrow("refused:")
  expect(() => refuseUnusableUrl("origin", ["origin"])).toThrow(
    "refused: origin names a configured remote, not a URL",
  )
  expect(refuseUnusableUrl("https://example.com/owner/repository.git", ["origin"])).toBeUndefined()
})

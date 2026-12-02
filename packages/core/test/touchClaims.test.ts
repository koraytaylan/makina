import { expect, test } from "bun:test"
import { isExactFileTouch, unclaimedChanges } from "../src/touchClaims.ts"

test("only one exact file is an exact touch: globs and directories are not", () => {
  expect(isExactFileTouch("src/core/controller.ts")).toBe(true)
  expect(isExactFileTouch("./src/core/controller.ts")).toBe(true)
  expect(isExactFileTouch("src/*.ts")).toBe(false)
  expect(isExactFileTouch("src/**")).toBe(false)
  expect(isExactFileTouch("src/core/")).toBe(false)
  expect(isExactFileTouch(".")).toBe(false)
})

test("changes outside the exact touches are reported, and host-protected paths never count", () => {
  const exempt = (path: string) =>
    path.startsWith("docs/plans/0002/") || path === "bun.lock" || path.startsWith(".makina/")
  const outside = unclaimedChanges(
    [
      "src/core/controller.ts",
      "./src/core/controller.ts",
      "src/core/other.ts",
      "docs/plans/0002/tasks/0101.md",
      "bun.lock",
      ".makina/factory.toml",
      "src/core/other.ts",
    ],
    ["src/core/controller.ts"],
    exempt,
  )
  expect(outside).toEqual(["src/core/other.ts"])
})

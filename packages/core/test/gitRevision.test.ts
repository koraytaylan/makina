import { afterEach, expect, test } from "bun:test"
import { chmod, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { branchExists, resolveRevision, revParse } from "../src/gitRepository.ts"
import { READ_WRITE_MODE, removeFixtures } from "./execution.ts"
import { gitDirectories, MISSING_OBJECT, repository } from "./gitFixtures.ts"

afterEach(() => removeFixtures(gitDirectories.splice(0)))

/** Characters of an object id that name its loose object's directory. */
const LOOSE_DIRECTORY_LENGTH = 2

test("resolveRevision answers undefined only when Git finds no such object", async () => {
  const { root } = await repository()
  const head = await revParse(root, "HEAD")
  expect(await resolveRevision(root, `${head}^{commit}`)).toBe(head)
  expect(await resolveRevision(root, `${MISSING_OBJECT}^{commit}`)).toBeUndefined()
  expect(await resolveRevision(root, "refs/heads/nope")).toBeUndefined()
  expect(await resolveRevision(root, `${head}:absent.txt`)).toBeUndefined()
  expect(await branchExists(root, "nope")).toBe(false)
})

test("resolveRevision rejects when Git fails, never reading the failure as absence", async () => {
  const { root } = await repository()
  const head = await revParse(root, "HEAD")
  const loose = join(
    root,
    ".git",
    "objects",
    head.slice(0, LOOSE_DIRECTORY_LENGTH),
    head.slice(LOOSE_DIRECTORY_LENGTH),
  )
  await chmod(loose, READ_WRITE_MODE)
  await writeFile(loose, "not a Git object\n")
  await expect(resolveRevision(root, `${head}^{commit}`)).rejects.toThrow(`${head}^{commit}`)
})

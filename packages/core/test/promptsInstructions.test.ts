/** Instruction discovery: the agreements and READMEs a task's touches collect. */

import { describe, expect, test } from "bun:test"
import { chmod, mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { collectInstructionFiles } from "../src/promptsInstructions.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-instructions-")

/** Permission bits that deny every access to a directory's entries. */
const NO_ACCESS_MODE = 0o000
/** Permission bits that restore owner access for cleanup. */
const OWNER_ACCESS_MODE = 0o700

describe("collectInstructionFiles", () => {
  test("names ancestor agreements and nested READMEs, skipping missing files", async () => {
    const root = await scratch()
    await mkdir(join(root, "src", "deep"), { recursive: true })
    await writeFile(join(root, "AGENTS.md"), "root")
    await writeFile(join(root, "README.md"), "root readme")
    await writeFile(join(root, "src", "CONTRIBUTING.md"), "src")
    await writeFile(join(root, "src", "README.md"), "src readme")
    expect(await collectInstructionFiles(root, ["src/deep/file.ts"])).toEqual({
      agreements: [join(root, "AGENTS.md"), join(root, "src", "CONTRIBUTING.md")],
      readmes: [join(root, "src", "README.md")],
    })
  })

  test("a directory claim reads its own directory's instructions, with or without a slash", async () => {
    const root = await scratch()
    await mkdir(join(root, "src", "ui"), { recursive: true })
    await writeFile(join(root, "src", "ui", "AGENTS.md"), "ui")
    await writeFile(join(root, "src", "ui", "README.md"), "ui readme")
    await writeFile(join(root, "src", "ui", "view.ts"), "export {}")
    const own = {
      agreements: [join(root, "src", "ui", "AGENTS.md")],
      readmes: [join(root, "src", "ui", "README.md")],
    }
    const claims = ["src/ui", "src/ui/", "./src/ui//", "src/ui/**", "src/ui/*.ts"]
    const found = await Promise.all(claims.map((claim) => collectInstructionFiles(root, [claim])))
    for (const files of found) {
      expect(files).toEqual(own)
    }
    // An existing file claim probes `<file>/AGENTS.md` as absent and still finds its ancestors.
    expect(await collectInstructionFiles(root, ["src/ui/view.ts"])).toEqual(own)
    expect(await collectInstructionFiles(root, ["src/x.ts"])).toEqual({
      agreements: [],
      readmes: [],
    })
    expect(await collectInstructionFiles(root, [".", "**/*.ts"])).toEqual({
      agreements: [],
      readmes: [],
    })
  })

  test("fails closed on an unreadable directory instead of dropping its instructions", async () => {
    const root = await scratch()
    const locked = join(root, "locked")
    try {
      await mkdir(locked)
      await writeFile(join(locked, "AGENTS.md"), "binding")
      await chmod(locked, NO_ACCESS_MODE)
      // Root bypasses permission bits, so the unreadable case is only observable for other users.
      if (process.getuid?.() !== 0) {
        await expect(collectInstructionFiles(root, ["locked/file.ts"])).rejects.toMatchObject({
          code: "EACCES",
        })
      }
    } finally {
      await chmod(locked, OWNER_ACCESS_MODE).catch(() => undefined)
    }
  })
})

import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

/** Writes the scripted developer's file in its checkout and returns its COMPLETE report. */
export async function scriptedDeveloperReply(directory: string): Promise<string> {
  await mkdir(join(directory, "src"), { recursive: true })
  await writeFile(join(directory, "src/result.ts"), "export const result = true\n")
  return JSON.stringify({
    status: "COMPLETE",
    summary: "Created src/result.ts; test -f src/result.ts pending host execution.",
    attempted: ["Created src/result.ts for the configured host proof"],
    reason: "",
    failed: [],
  })
}

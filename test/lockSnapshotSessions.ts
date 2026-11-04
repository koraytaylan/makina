
import { existsSync, readdirSync, } from "node:fs"
import { CommandSessions } from "./commandSessions.ts"

/** Records the approval locks present at the instant the "started" notice reaches the host. */
export class LockSnapshotSessions extends CommandSessions {
  /** Lock files seen when the started notice was delivered; undefined until then. */
  locksAtStart?: string[]

  private readonly controlDir: string

  constructor(controlDir: string, currentRoot: () => string) {
    super(currentRoot)
    this.controlDir = controlDir
  }

  override synthetic(input: Record<string, unknown>): Promise<unknown> {
    if (this.locksAtStart === undefined && String(input.text).includes("approval started")) {
      // Synchronous, so the approval cannot register or dispose between the notice and the read.
      let choice: string[]
      if (existsSync(this.controlDir)) {
        choice = readdirSync(this.controlDir).filter((name) => name.endsWith(".lock"))
      } else {
        choice = []
      }
      this.locksAtStart = choice
    }
    return super.synthetic(input)
  }
}

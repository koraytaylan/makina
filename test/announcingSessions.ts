
import { CommandSessions } from "./commandSessions.ts"

/** Sessions whose first role-model announcement, sent once preflight admitted the run, calls a hook. */
export class AnnouncingSessions extends CommandSessions {
  onModelsAnnounced?: () => void

  override synthetic(input: Record<string, unknown>): Promise<unknown> {
    const announced = this.onModelsAnnounced
    if (announced && String(input.description).startsWith("Models:")) {
      this.onModelsAnnounced = undefined
      announced()
    }
    return super.synthetic(input)
  }
}

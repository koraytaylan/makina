import { PROVIDER_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { PlanningApi } from "./planningApi.ts"

export class LocationShapeApi extends PlanningApi {
  private readonly invokingSession: string
  private readonly location: unknown
  /** An older host's legacy `directory` field, reported beside the location. */
  private readonly legacyDirectory?: unknown

  constructor(root: string, invokingSession: string, location: unknown, legacyDirectory?: unknown) {
    super(root)
    this.invokingSession = invokingSession
    this.location = location
    this.legacyDirectory = legacyDirectory
  }
  override get(input: { [SESSION_ID_FIELD]: string }): Promise<Record<string, unknown>> {
    if (input.sessionID !== this.invokingSession) {
      return super.get(input)
    }
    let choice5: Partial<{ directory: unknown }>
    if (this.legacyDirectory === undefined) {
      choice5 = {}
    } else {
      choice5 = { directory: this.legacyDirectory }
    }
    return Promise.resolve({
      location: this.location,
      ...choice5,
      model: { [PROVIDER_ID_KEY]: "test", id: "main", variant: "medium" },
    })
  }
}

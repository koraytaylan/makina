/** What the Jira work source's tests share: the fake credential, the bounds and the secret check. */
import { errorMessage } from "../src/errorMessage.ts"
import type { HttpLimits } from "../src/httpClient.ts"
import type { JiraDeployment } from "../src/types.ts"
import type { FakeJiraOptions } from "./fakeJira.ts"
import { FAST_LIMITS } from "./httpServer.ts"

export const TOKEN = "test-token"
export const EMAIL = "dev@example.test"

/** The fast limits with room for a listing page, whose reply passes FAST_LIMITS' byte cap. */
export const JIRA_LIMITS: HttpLimits = { ...FAST_LIMITS, maxBytes: 262_144 }

/** A fake Jira of `deployment` that takes TOKEN (and EMAIL on Cloud), `pageSize` issues per page. */
export function jiraOptions(deployment: JiraDeployment, pageSize?: number): FakeJiraOptions {
  return { deployment, email: EMAIL, token: TOKEN, pageSize }
}

/** The values of `secrets` that `error`'s message quotes; a test expects none. */
export function quotedSecrets(error: unknown, secrets: readonly string[]): readonly string[] {
  const message = errorMessage(error)
  return secrets.filter((secret) => message.includes(secret))
}

/** The request-delivery end-to-end harness: a fixture run whose settings deliver to a bare remote and a fake GitHub. */
import { join } from "node:path"
import { gitOk } from "@makina/core/git.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { type FakeGithub, fakeGithub } from "@makina/core/test/fakeGithub.ts"
import type { Script } from "./factoryE2eFakeSession.ts"
import { type Harness, harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

const remoteDirectories = scratchDirectories("makina-e2e-delivery-remote-")

/** The repository the fake GitHub hosts. */
export const DELIVERY_REPOSITORY = "acme/widgets"

/** The variable the settings name for the forge token. */
export const DELIVERY_TOKEN_VARIABLE = "MAKINA_E2E_FORGE_TOKEN"

/** The token the fake GitHub accepts; a test sets it through `withEnv`. */
export const DELIVERY_TOKEN = "test-token"

/** A fixture run that delivers as a pull request to `remote`, a bare repository, and `github`. */
export interface DeliveryHarness extends Harness {
  readonly remote: string
  readonly github: FakeGithub
}

/**
 * The fixture run of `name`, its base pushed to a fresh bare remote named `origin` and its settings
 * delivering to the fake GitHub, which reads the remote's branches; stop `github` afterwards.
 * `script` adds role handlers, such as a feedback round's architect and reviewer, and `plan` asks for a
 * second task.
 */
export async function deliveryHarness(
  name: string,
  script: Script = {},
  plan: { secondTask?: boolean } = {},
): Promise<DeliveryHarness> {
  const h = await harness(
    name,
    "bun run checks/verify-mathmod.ts",
    { develop: DEVELOP, review: ACCEPT, ...script },
    plan,
  )
  const remote = join(await remoteDirectories(), "remote.git")
  await gitOk(h.root, ["init", "-q", "--bare", remote])
  await gitOk(h.root, ["remote", "add", "origin", remote])
  await gitOk(h.root, ["push", "-q", "origin", "main"])
  const github = await fakeGithub({
    repository: DELIVERY_REPOSITORY,
    token: DELIVERY_TOKEN,
    bareRepository: remote,
  })
  h.config.github = {
    tokenEnv: DELIVERY_TOKEN_VARIABLE,
    apiUrl: github.url,
    repository: DELIVERY_REPOSITORY,
  }
  h.config.delivery = { kind: "pull_request", forge: "github", remote: "origin", draft: false }
  return { ...h, remote, github }
}

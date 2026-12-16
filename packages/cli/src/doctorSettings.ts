import { loadFactoryConfig } from "@makina/core/config.ts"
import { MODEL_ROLES } from "@makina/core/configModels.ts"

/** Read the effective factory settings without running commands or registering service credentials. */
async function describeSettings(root: string): Promise<string[]> {
  const config = await loadFactoryConfig(root, { apply: false })
  let delivery = "local"
  if (config.delivery) {
    delivery = `pull_request via ${config.delivery.remote}`
  }
  const models = MODEL_ROLES.map((role) => `${role} ${config.models[role] ?? "inherit"}`)
  const gates = config.gates.map((gate) => `${gate.name} (${gate.scope ?? "integration"})`)
  return [
    `Factory delivery ${delivery}, concurrency ${config.concurrency}, gate slots ${config.gateSlots}.`,
    `Role models — ${models.join(", ")}.`,
    `Configured gates — ${gates.join(", ")}.`,
  ]
}

export { describeSettings }

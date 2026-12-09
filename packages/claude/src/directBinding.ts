/**
 * The direct workflows the core bound to this engine (`MakinaHost.bindDirectWorkflows`), which the
 * plan, implement and repair command runs start. They live in process-wide state, like the role
 * runtime, so a reloaded command module reaches the instance the core bound.
 */

import type { DirectWorkflows } from "@makina/core/directWorkflows.ts"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"

interface DirectBindingRegistry {
  direct: DirectWorkflows | undefined
}

function directBindingRegistry(): DirectBindingRegistry {
  return reloadSafeRegistry<DirectBindingRegistry>("claude-direct-workflows", () => ({
    direct: undefined,
  }))
}

/**
 * Binds the workflows the command runs start. The returned function unbinds them, but only while
 * they are still the bound ones, so an unload never unbinds a successor's.
 */
function bindDirectWorkflows(direct: DirectWorkflows): () => void {
  const registry = directBindingRegistry()
  registry.direct = direct
  return () => {
    if (registry.direct === direct) {
      registry.direct = undefined
    }
  }
}

/**
 * The bound workflows.
 * @throws {Error} A refusal while no core instance is loaded, or after it unloaded.
 */
function boundDirectWorkflows(): DirectWorkflows {
  const { direct } = directBindingRegistry()
  if (direct === undefined) {
    throw new Error(asRefusal("Makina is not loaded in this session, so nothing was started"))
  }
  return direct
}

export { bindDirectWorkflows, boundDirectWorkflows }

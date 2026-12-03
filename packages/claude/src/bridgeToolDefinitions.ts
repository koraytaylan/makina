/** The one tool the engine keeps for the mod, as tools/list advertises it. */

import { BRIDGE_HELLO_TOOL } from "./bridgeProtocol.ts"
import type { McpToolDefinition } from "./contract.ts"
import { PANE_TITLE } from "./paneModel.ts"

/** Definition of host_hello, which takes no argument and no credential; the model must never call it. */
const BRIDGE_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: BRIDGE_HELLO_TOOL,
    description: `Internal to the ${PANE_TITLE} mod: ${BRIDGE_HELLO_TOOL}. Never call.`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
]

export { BRIDGE_TOOL_DEFINITIONS }

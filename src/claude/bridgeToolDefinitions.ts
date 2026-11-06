/** The bridge tools as tools/list advertises them. */

import {
  BRIDGE_COMMAND_TOOL,
  BRIDGE_FACTS_TOOL,
  BRIDGE_HELLO_TOOL,
  BRIDGE_POLL_TOOL,
  BRIDGE_POLL_WAIT_MS,
  BRIDGE_REPLY_TOOL,
  BRIDGE_ROLE_EVENT_TOOL,
  type BridgeToolName,
} from "./bridgeProtocol.ts"
import type { McpToolDefinition } from "./contract.ts"
import { PANE_TITLE } from "./paneModel.ts"

/** One bridge tool's definition; every bridge call carries the bridge token. */
function bridgeTool(
  name: BridgeToolName,
  properties: Record<string, unknown>,
  required: readonly string[],
): McpToolDefinition {
  const inputSchema = {
    type: "object",
    properties: { ...properties, token: { type: "string" } },
    required: [...required, "token"],
    additionalProperties: false,
  }
  return {
    name,
    description: `Internal bridge for the ${PANE_TITLE} mod: ${name}. Never call.`,
    inputSchema,
  }
}

/** Definitions of the bridge tools tools/list advertises; the model must never call them. */
const BRIDGE_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  bridgeTool(
    BRIDGE_POLL_TOOL,
    {
      waitMs: { type: "integer", minimum: 0, maximum: BRIDGE_POLL_WAIT_MS },
      loopId: { type: "string" },
    },
    ["waitMs", "loopId"],
  ),
  bridgeTool(BRIDGE_REPLY_TOOL, { id: { type: "string" }, payload: {} }, ["id", "payload"]),
  bridgeTool(BRIDGE_FACTS_TOOL, { model: { type: "string" }, effort: { type: "string" } }, [
    "model",
    "effort",
  ]),
  bridgeTool(BRIDGE_COMMAND_TOOL, { name: { type: "string" }, args: { type: "string" } }, [
    "name",
    "args",
  ]),
  bridgeTool(BRIDGE_ROLE_EVENT_TOOL, { event: { type: "object" } }, ["event"]),
  // The one bridge tool without a credential: it names the file the credential is read from.
  {
    name: BRIDGE_HELLO_TOOL,
    description: `Internal bridge for the ${PANE_TITLE} mod: ${BRIDGE_HELLO_TOOL}. Never call.`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
]

export { BRIDGE_TOOL_DEFINITIONS }

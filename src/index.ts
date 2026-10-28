import { Plugin } from "@opencode/plugin"
import { setupMakina } from "./opencode/plugin.ts"

/** Server entrypoint registering Makina commands and tools; TUI features use the separate entrypoint. */
export default Plugin.define({
  id: "makina",
  // Only the context is forwarded, so no host argument can reach the internal setup options.
  setup: (context) => setupMakina(context),
})

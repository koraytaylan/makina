import { Plugin } from "@opencode/plugin"
import { setupMakina } from "./plugin.ts"

/** Server entrypoint registering Makina commands and tools; TUI features use the separate entrypoint. */
export default Plugin.define({
  id: "makina",
  setup: setupMakina,
})

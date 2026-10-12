import { Plugin } from "@opencode/plugin"
import { setupMakina } from "./plugin.ts"

export default Plugin.define({
  id: "makina",
  setup: setupMakina,
})

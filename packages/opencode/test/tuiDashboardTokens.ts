/** The theme tokens the dashboard reads, as fixed colors a render test can run over. */
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { RGBA } from "@opentui/core"

/** The accent hue step the dashboard reads. */
const ACCENT_HUE_STEP = 400

/** Every theme token the dashboard consumes; an unused one is left out, so a new use fails its test. */
function dashboardTokens() {
  const base = RGBA.fromHex("#eeeeee")
  const muted = RGBA.fromHex("#888888")
  const accent = RGBA.fromHex("#4488ff")
  const text = {
    base,
    muted,
    feedback: {
      warning: { base: RGBA.fromHex("#ffff88"), muted },
      success: { base: RGBA.fromHex("#88ff88"), muted },
      error: { base: RGBA.fromHex("#ff8888"), muted },
      info: { base: RGBA.fromHex("#88ffff"), muted },
    },
  } satisfies Pick<TuiContext["theme"]["text"], "base" | "muted" | "feedback">
  const background = {
    base: RGBA.fromHex("#111111"),
    raised: { base: RGBA.fromHex("#222222"), high: RGBA.fromHex("#333333"), max: base },
  } satisfies Pick<TuiContext["theme"]["background"], "base" | "raised">
  const markdown = {
    heading: accent,
    strong: base,
    emphasis: base,
    code: base,
    link: accent,
    listItem: base,
    blockQuote: muted,
  } satisfies Partial<TuiContext["theme"]["markdown"]>
  const syntax = { comment: muted, string: base } satisfies Partial<TuiContext["theme"]["syntax"]>
  const hue = { accent: { [ACCENT_HUE_STEP]: accent } } satisfies {
    accent: Pick<TuiContext["theme"]["hue"]["accent"], typeof ACCENT_HUE_STEP>
  }
  return { text, background, markdown, syntax, hue }
}

export { dashboardTokens }

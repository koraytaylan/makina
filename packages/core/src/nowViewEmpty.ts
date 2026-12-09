import type { NowView } from "./nowViewTypes.ts"

/** The view a host shows before its first load. */
const emptyNowView: NowView = {
  state: "idle",
  blocks: [],
  moreBlocks: 0,
  quiet: [],
  idle: { headline: "Nothing is running.", lines: [] },
  hint: "",
  counts: { plans: 0 },
  watch: { kind: "off", text: "" },
  failures: [],
  opens: [],
}

export { emptyNowView }

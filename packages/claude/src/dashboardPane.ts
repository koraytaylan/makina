/**
 * The dashboard pane's reply built from the checkout: the head of the Now view (`paneNow.ts`), whose
 * fragments the mod reads in pages, and the index of the plans in the order the dashboard loads them
 * (`panePlans.ts`), whose rows it reads in pages too. The reply loads the data, keeps both lists for
 * the page requests and encodes the two heads, which always fit one command reply.
 */

import type { DashboardPlan } from "@makina/core/dashboardTypes.ts"
import { cachedCheckoutRoot } from "./checkoutRootCache.ts"
import type { CommandContext } from "./commandSupport.ts"
import { NO_PLANS_TEXT } from "./dashboardSummary.ts"
import { encodePaneModel, type PaneModel } from "./paneModel.ts"
import { loadPaneNow } from "./paneNow.ts"
import type { PaneNowHead } from "./paneNowModel.ts"
import { livePlanMetrics, panePlanDigest, planRows, rememberPanePlans } from "./panePlans.ts"

/** The pane model of a checkout's loaded plans and the head of its Now view; the plan rows are every plan's, newest first. */
function dashboardPaneModel(plans: readonly DashboardPlan[], now: PaneNowHead): PaneModel {
  const rows = planRows(plans)
  return {
    now,
    plans: {
      total: rows.length,
      digest: panePlanDigest(rows),
      live: livePlanMetrics(plans, rows),
      rows,
      ...(rows.length === 0 && { empty: NO_PLANS_TEXT }),
    },
  }
}

/**
 * The encoded pane model of the context's checkout, as of now. Its Now fragments and its plan rows
 * stay here as the latest snapshot, for the page requests the reply's digests name.
 */
async function dashboardPaneReply(context: CommandContext, includeLive: boolean): Promise<string> {
  const root = await cachedCheckoutRoot(context.projectDir)
  const { head, plans } = await loadPaneNow(root)
  const model = dashboardPaneModel(plans, head)
  rememberPanePlans(model.plans)
  return encodePaneModel(model, includeLive)
}

export { dashboardPaneModel, dashboardPaneReply }

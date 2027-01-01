/** Renders what stands inside the dashboard's card as the whole document a browser gets on
 *  https, with the style and the scripts of Signed-in apps. */

import { SIGN_INS_SCRIPTS, SIGN_INS_STYLE } from "../../../oauth/pages/sign-ins-page.js"
import { collectPageCode, renderDashboardShell } from "../../utils/dashboard-html.js"

const pageCode = collectPageCode({
  sections: [
    {
      slug: "sign-ins",
      isOn: true,
      name: "Signed-in apps",
      title: "Signed-in apps",
      style: SIGN_INS_STYLE,
      scripts: SIGN_INS_SCRIPTS,
      answer: () => ({ kind: "not_found" }),
    },
  ],
  sessionScripts: [],
})

export const renderInDashboard = (bodyHtml: string): string => {
  return renderDashboardShell({ title: "Signed-in apps", bodyHtml, pageCode })
}

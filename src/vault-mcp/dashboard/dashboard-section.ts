/** What a section of the dashboard is made of. The dashboard signs the owner in, draws the
 *  frame and sends the answers. A section says what stands below its own address. */

import type { Logger } from "../../logger.js"

/** What a signed-in owner asked a section for. */
export type SectionRequest = {
  /** The address the section was opened at. Its links and forms lead there or below. */
  sectionPath: string
  /** The page that signs browsers out of the dashboard. A section's form can post
   *  `action=sign_out_everywhere` there, which signs out every browser. */
  signOutPath: string
  /** What stands after `sectionPath`, "/" for the section's first page. */
  subPath: string
  query: URLSearchParams
  /** What a form sent, or undefined when an address was opened. Only a form may change
   *  anything. */
  formFields: Readonly<Record<string, unknown>> | undefined
}

export type SectionAnswer =
  /** The page inside the frame. Whatever came from a request or a note is escaped in it. */
  | { kind: "page"; bodyHtml: string }
  /** The browser opens this address next, as after a form whose page has its own address. */
  | { kind: "redirect"; path: string }
  | { kind: "not_found" }
  | { kind: "invalid_form" }

export type DashboardSection = {
  /** Its address below /dashboard, such as "sign-ins". "sign-out" is taken
   *  (SIGN_OUT_SUB_PATH). */
  slug: string
  /** An address it had before the dashboard, where it still answers. */
  formerPath?: string
  isOn: boolean
  /** Its name in the dashboard's header. */
  name: string
  /** What the browser's tab is called on its pages. */
  title: string
  /** - The style and the scripts go into every page of the dashboard, so both must be fixed
   *    text, and a script must do nothing on a page without its elements.
   *  - Every form posts, unless it changes nothing, and every button that sends one has its
   *    pressed text in `data-pressed` (renderPressedButtonScript). */
  style: string
  scripts: ReadonlyArray<string>
  answer: (request: SectionRequest, requestLogger: Logger) => SectionAnswer | Promise<SectionAnswer>
}

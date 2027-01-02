/** Stands in for a browser tab at http://localhost, with what the dashboard's session
 *  script uses. The requests it sends and what it shows can be read afterwards. */

import { runInNewContext } from "node:vm"
import { renderPressedButtonScript } from "../../../../http/utils/form-scripts.js"
import { createFormScriptHarness } from "../../../../http/utils/__tests__/helpers/form-script-harness.js"
import { STORAGE_SESSION_SCRIPT } from "../../storage-session-script.js"

export const SESSION_KEY = "vault-cortex-dashboard-session"
const ORIGIN = "http://localhost:8000"

type Answer = {
  html?: string
  /** What X-Dashboard-Session holds. */
  session?: string
  /** Where a redirect led to. */
  redirectedTo?: string
}

const createStorage = (entries: Record<string, string>) => {
  const values = new Map(Object.entries(entries))
  return {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => values.set(name, value),
    removeItem: (name: string) => values.delete(name),
    readAll: () => Object.fromEntries(values),
  }
}

/** Reads a form's fields and the pressed button as a browser does. */
class FormFields {
  readonly #form: { fields: string[][] }
  readonly #submitter: { name: string; value: string }
  constructor(form: { fields: string[][] }, submitter: { name: string; value: string }) {
    this.#form = form
    this.#submitter = submitter
  }
  [Symbol.iterator]() {
    return [...this.#form.fields, [this.#submitter.name, this.#submitter.value]].values()
  }
}

export const openFakeTab = ({
  address = "/dashboard/sign-ins",
  tabStorage = {},
  sharedStorage = {},
  visit = "navigate",
  answer,
  hasAutofocus = false,
  blocksSiteData = false,
}: {
  address?: string
  tabStorage?: Record<string, string>
  sharedStorage?: Record<string, string>
  /** How the browser came to the address. */
  visit?: "navigate" | "back_forward" | "reload"
  /** What the server sends for each request, or nothing when it can't be reached. */
  answer?: (request: { method: string; address: string; sessionId: string | undefined }) => Answer
  /** Whether the written page has a field with `autofocus`. */
  hasAutofocus?: boolean
  /** Whether the browser refuses this address its storage. */
  blocksSiteData?: boolean
}) => {
  const url = new URL(address, ORIGIN)
  const sessionStorage = createStorage(tabStorage)
  const localStorage = createStorage(sharedStorage)
  const requests: Array<{ method: string; address: string; headers: object; fields?: unknown }> = []
  const navigations: string[] = []
  const history = {
    scrollRestoration: "auto",
    replaceState: (_state: unknown, _title: string, target: string) => {
      navigations.push(`address becomes ${target}`)
    },
  }
  const shown: string[] = []
  const shownNotices: string[] = []
  /** Where the script scrolled to, and "field" when it put the cursor in the field. */
  const broughtIntoView: Array<number | "field"> = []
  const field = { focus: () => broughtIntoView.push("field") }
  const pageDocument = Object.assign(new EventTarget(), {
    body: { hidden: false },
    open: () => undefined,
    close: () => undefined,
    write: (html: string) => shown.push(html),
    querySelector: () => (hasAutofocus ? field : null),
    getElementById: (id: string) => ({
      removeAttribute: (name: string) => shownNotices.push(`${id} is not ${name}`),
    }),
  })
  const pageWindow = Object.assign(new EventTarget(), {
    scrollY: 0,
    scrollTo: (_left: number, top: number) => broughtIntoView.push(top),
  })
  const fetchAnswer = async (
    requestAddress: string,
    options: { method?: string; body?: URLSearchParams; headers: Record<string, string> },
  ) => {
    const requestUrl = new URL(requestAddress, url)
    const method = options.method ?? "GET"
    requests.push({
      method,
      address: requestUrl.pathname + requestUrl.search,
      headers: { ...options.headers },
      ...(options.body ? { fields: [...options.body] } : {}),
    })

    if (!answer) throw new TypeError("Failed to fetch")
    const {
      html = "",
      session,
      redirectedTo,
    } = answer({
      method,
      address: requestUrl.pathname + requestUrl.search,
      sessionId: options.headers["X-Dashboard-Session"],
    })
    return {
      headers: new Headers(session === undefined ? {} : { "X-Dashboard-Session": session }),
      redirected: redirectedTo !== undefined,
      url: new URL(redirectedTo ?? requestUrl.pathname + requestUrl.search, ORIGIN).href,
      text: async () => html,
    }
  }
  const browser = {
    window: pageWindow,
    document: pageDocument,
    sessionStorage,
    get localStorage() {
      if (blocksSiteData) throw new Error("The operation is insecure.")
      return localStorage
    },
    location: {
      href: url.href,
      origin: ORIGIN,
      pathname: url.pathname,
      search: url.search,
      replace: (target: string) => navigations.push(`replace ${target}`),
      assign: (target: string) => navigations.push(`assign ${target}`),
      reload: () => navigations.push("reload"),
    },
    history,
    performance: { getEntriesByType: () => [{ type: visit }] },
    fetch: fetchAnswer,
    URLSearchParams,
    FormData: FormFields,
    console: { error: () => undefined },
    setTimeout,
    clearTimeout,
  }

  /** Runs the page's scripts, as the browser does for each document of the tab. */
  const runScripts = (): void => {
    for (const script of [renderPressedButtonScript(), STORAGE_SESSION_SCRIPT]) {
      runInNewContext(`{${script}}`, browser)
    }
  }
  runScripts()

  /** Presses a form's button and returns whether the browser sends the form itself. */
  const pressButton = ({
    action,
    method = "post",
    fields = [],
    button = { name: "action", value: "sign_out" },
  }: {
    action?: string
    method?: "get" | "post"
    fields?: string[][]
    button?: { name: string; value: string }
  }): (() => boolean) => {
    const harness = createFormScriptHarness({ feedbackReset: undefined, pageDocument, pageWindow })
    Object.assign(harness.form, {
      method,
      fields,
      getAttribute: () => action ?? null,
    })
    const submitter = { ...button, textContent: "Press", dataset: { pressed: "Pressed…" } }
    return () => harness.press(submitter)
  }

  return {
    requests,
    navigations,
    history,
    shown,
    shownNotices,
    broughtIntoView,
    pageDocument,
    pageWindow,
    runScripts,
    pressButton,
    readStoredId: () => localStorage.getItem(SESSION_KEY),
    /** Signs in again in another tab of the same browser. */
    storeIdInAnotherTab: (sessionId: string) => localStorage.setItem(SESSION_KEY, sessionId),
    readTabStorage: sessionStorage.readAll,
  }
}

import { runInNewContext } from "node:vm"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  FORGET_FORM_SCRIPT,
  renderPressedButtonScript,
  SHOW_TOKEN_SCRIPT,
} from "../form-scripts.js"
import { createFormScriptHarness } from "./helpers/form-script-harness.js"

const loadFormScript = ({
  feedbackReset,
  pressedStateMs,
}: {
  feedbackReset?: "departure"
  pressedStateMs?: number
} = {}) => {
  const harness = createFormScriptHarness({ feedbackReset })
  const { formClasses, pageDocument, pageWindow } = harness
  const button = { textContent: "Continue", dataset: { pressed: "Continuing…" } }
  runInNewContext(renderPressedButtonScript(pressedStateMs), {
    document: pageDocument,
    window: pageWindow,
    setTimeout,
    clearTimeout,
  })

  const createSubmitEvent = (): Event => harness.createSubmitEvent(button)
  const press = (): boolean => harness.press(button)
  const readState = () => ({ text: button.textContent, classes: [...formClasses] })
  return { pageDocument, pageWindow, createSubmitEvent, press, readState }
}

describe("form submission feedback", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("leaves an already canceled submission unchanged", () => {
    const page = loadFormScript({ feedbackReset: "departure" })
    const submitEvent = page.createSubmitEvent()
    submitEvent.preventDefault()

    expect(page.pageDocument.dispatchEvent(submitEvent)).toBe(false)
    expect(page.readState()).toEqual({ text: "Continue", classes: [] })
  })

  it.each([
    { label: "the default interval", pressedStateMs: undefined, interval: 10_000 },
    { label: "a page's longer interval", pressedStateMs: 120_000, interval: 120_000 },
  ])(
    "keeps $label across departure when no reset policy is set",
    ({ pressedStateMs, interval }) => {
      const page = loadFormScript(pressedStateMs === undefined ? {} : { pressedStateMs })

      expect(page.press()).toBe(true)
      page.pageWindow.dispatchEvent(new Event("pagehide"))
      vi.advanceTimersByTime(interval - 1)

      expect(page.press()).toBe(false)
      expect(page.readState()).toEqual({ text: "Continuing…", classes: ["sent"] })
      vi.advanceTimersByTime(1)

      expect(page.readState()).toEqual({ text: "Continue", classes: [] })
      expect(page.press()).toBe(true)
    },
  )

  it("restores an opted-in form when its page leaves", () => {
    const page = loadFormScript({ feedbackReset: "departure" })

    expect(page.press()).toBe(true)
    expect(page.readState()).toEqual({ text: "Continuing…", classes: ["sent"] })
    page.pageWindow.dispatchEvent(new Event("pagehide"))

    expect(page.readState()).toEqual({ text: "Continue", classes: [] })
    expect(page.press()).toBe(true)
  })

  it("does not let a departed submission's timeout clear a newer submission", () => {
    const page = loadFormScript({ feedbackReset: "departure" })
    expect(page.press()).toBe(true)
    vi.advanceTimersByTime(500)
    page.pageWindow.dispatchEvent(new Event("pagehide"))
    vi.advanceTimersByTime(500)
    expect(page.press()).toBe(true)

    vi.advanceTimersByTime(9_000)

    expect(page.readState()).toEqual({ text: "Continuing…", classes: ["sent"] })
    expect(page.press()).toBe(false)
    vi.advanceTimersByTime(1_000)

    expect(page.readState()).toEqual({ text: "Continue", classes: [] })
    expect(page.press()).toBe(true)
  })

  it("keeps suppression through focus and visibility changes", () => {
    const page = loadFormScript({ feedbackReset: "departure" })
    expect(page.press()).toBe(true)

    page.pageWindow.dispatchEvent(new Event("blur"))
    page.pageDocument.dispatchEvent(new Event("visibilitychange"))
    page.pageWindow.dispatchEvent(new Event("focus"))

    expect(page.press()).toBe(false)
    expect(page.readState()).toEqual({ text: "Continuing…", classes: ["sent"] })
  })
})

describe("Show button of a token field", () => {
  const loadShowScript = (fieldName: "token" | "password" = "token") => {
    const pageDocument = new EventTarget()
    runInNewContext(SHOW_TOKEN_SCRIPT, { document: pageDocument })
    const tokenInput = { type: "password" }
    // Holds only what a browser finds by the field's form name.
    const form = { elements: { [fieldName]: tokenInput } }
    const showButton = {
      textContent: "Show",
      dataset: { shows: fieldName },
      form,
      closest: (selector: string) => (selector === ".reveal" ? showButton : null),
    }
    const translatedText = { closest: showButton.closest }
    const otherButton = { form, closest: () => null }
    const press = (button: object) => {
      pageDocument.dispatchEvent(
        Object.defineProperty(new Event("click"), "target", { value: button }),
      )
      return { fieldType: tokenInput.type, buttonText: showButton.textContent }
    }
    return { showButton, translatedText, otherButton, press }
  }

  it.each(["token", "password"] as const)(
    "shows a %s at the first press and hides it at the next",
    (fieldName) => {
      const { showButton, press } = loadShowScript(fieldName)

      expect([press(showButton), press(showButton)]).toEqual([
        { fieldType: "text", buttonText: "Hide" },
        { fieldType: "password", buttonText: "Show" },
      ])
    },
  )

  it("shows the token at a press of the text a translation put inside the button", () => {
    const { translatedText, press } = loadShowScript()

    expect(press(translatedText)).toEqual({ fieldType: "text", buttonText: "Hide" })
  })

  it("leaves the token masked at a press of anything else", () => {
    const { showButton, otherButton, press } = loadShowScript()

    // The press of the Show button proves that the script was listening.
    expect([press(otherButton), press(showButton)]).toEqual([
      { fieldType: "password", buttonText: "Show" },
      { fieldType: "text", buttonText: "Hide" },
    ])
  })
})

describe("a reload of a page that a form opened", () => {
  // A browser forgets the form of an entry that is replaced.
  it("sends no form again, and keeps what stands after the question mark", () => {
    const replaceState = vi.fn()
    const href = "https://vault.example/dashboard/changes?find=plan#day-7"

    runInNewContext(FORGET_FORM_SCRIPT, { history: { replaceState }, location: { href } })

    expect(replaceState).toHaveBeenCalledExactlyOnceWith(null, "", href)
  })
})

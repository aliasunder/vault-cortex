import { runInNewContext } from "node:vm"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderPressedButtonScript } from "../form-scripts.js"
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

import { describe, expect, it, onTestFinished } from "vitest"

import { createPrompts } from "../prompts.js"

/** Sets stdin's isTTY for one test. */
const setStdinIsTTY = (isTTY: boolean | undefined): void => {
  const originalIsTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY")
  onTestFinished(() => {
    if (originalIsTTY) {
      Object.defineProperty(process.stdin, "isTTY", originalIsTTY)
      return
    }
    Reflect.deleteProperty(process.stdin, "isTTY")
  })
  Object.defineProperty(process.stdin, "isTTY", { value: isTTY, configurable: true })
}

describe("inputIsTerminal", () => {
  // Node leaves isTTY undefined on a pipe, a file and /dev/null.
  it.each([
    { label: "true at a terminal", isTTY: true, inputIsTerminal: true },
    { label: "false when isTTY is undefined", isTTY: undefined, inputIsTerminal: false },
  ])("is $label", ({ isTTY, inputIsTerminal }) => {
    setStdinIsTTY(isTTY)

    expect(createPrompts().inputIsTerminal()).toBe(inputIsTerminal)
  })
})

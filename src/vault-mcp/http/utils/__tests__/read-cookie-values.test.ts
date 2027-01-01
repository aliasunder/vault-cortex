import { describe, expect, it } from "vitest"
import { readCookieValues } from "../read-cookie-values.js"

describe("the values of a cookie", () => {
  it.each([
    { label: "no Cookie header", header: undefined, values: [] },
    { label: "an empty Cookie header", header: "", values: [] },
    { label: "only other names", header: "other=1; my_session=2; session_2=3", values: [] },
    { label: "one value among other cookies", header: "a=1; session=abc; b=2", values: ["abc"] },
    { label: "two values under the name", header: "session=x; session=abc", values: ["x", "abc"] },
    { label: "a value with an equals sign", header: "session=abc==", values: ["abc=="] },
    { label: "an empty value", header: "session=", values: [""] },
    { label: "no space between the cookies", header: "a=1;session=abc", values: ["abc"] },
  ])("with $label", ({ header, values }) => {
    expect(readCookieValues(header, "session")).toEqual(values)
  })
})

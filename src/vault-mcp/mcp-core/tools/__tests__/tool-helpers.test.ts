import { describe, it, expect, expectTypeOf } from "vitest"
import { z } from "zod"
import { createStrictInputObject, formatDeleteResult, formatTextWindow } from "../tool-helpers.js"

describe("createStrictInputObject", () => {
  const createListingInput = () => {
    return createStrictInputObject({
      folder: z.string().min(1).optional(),
      glob: z.string().min(1).optional(),
    })
  }

  const listIssues = (schema: z.ZodType, input: unknown) => {
    const result = schema.safeParse(input)

    if (result.success) throw new Error("expected the parse to fail")
    return result.error.issues.map((issue) => ({ path: issue.path, message: issue.message }))
  }

  it("accepts the keys its shape declares", () => {
    const result = createListingInput().safeParse({ folder: "Projects", glob: "*.md" })
    expect(result).toEqual({ success: true, data: { folder: "Projects", glob: "*.md" } })
  })

  it("rejects an unknown key, naming it and the accepted keys", () => {
    expect(listIssues(createListingInput(), { folder: "Projects", globb: "*.md" })).toEqual([
      { path: [], message: 'unrecognized key "globb" (accepted: folder, glob)' },
    ])
  })

  it("names every unknown key in one issue", () => {
    expect(listIssues(createListingInput(), { folderr: "Projects", globb: "*.md" })).toEqual([
      { path: [], message: 'unrecognized keys "folderr", "globb" (accepted: folder, glob)' },
    ])
  })

  // Enforced by tsc, not by the test run
  it("types parsed input with only the declared keys", () => {
    expectTypeOf<z.output<ReturnType<typeof createListingInput>>>().toEqualTypeOf<{
      folder?: string | undefined
      glob?: string | undefined
    }>()
  })

  it("accepts and drops any key when the shape declares none", () => {
    const result = createStrictInputObject({}).safeParse({ random_string: "placeholder" })
    expect(result).toEqual({ success: true, data: {} })
  })

  it("reports an unknown key inside a nested strict object at that object's path", () => {
    const listingWithBounds = createStrictInputObject({
      created: createStrictInputObject({ before: z.string().optional() }).optional(),
    })
    expect(listIssues(listingWithBounds, { created: { befor: "2026-01-01" } })).toEqual([
      { path: ["created"], message: 'unrecognized key "befor" (accepted: before)' },
    ])
  })

  it("leaves a record's keys open", () => {
    const filterInput = createStrictInputObject({
      properties: z.record(z.string(), z.string()).optional(),
    })
    const result = filterInput.safeParse({ properties: { status: "active", owner: "me" } })
    expect(result).toEqual({
      success: true,
      data: { properties: { status: "active", owner: "me" } },
    })
  })

  it("keeps Zod's message for a declared key with a wrong value", () => {
    expect(listIssues(createListingInput(), { folder: 42 })).toEqual([
      { path: ["folder"], message: "Invalid input: expected string, received number" },
    ])
  })

  // A non-object input is the only other issue that reaches the object's error callback
  it("keeps Zod's message when the input is not an object", () => {
    expect(listIssues(createListingInput(), "Projects")).toEqual([
      { path: [], message: "Invalid input: expected object, received string" },
    ])
  })
})

describe("formatTextWindow", () => {
  it("reports zero lines for an empty rendition", () => {
    expect(
      formatTextWindow("empty.md", {
        startLine: 1,
        endLine: 0,
        totalLines: 0,
      }),
    ).toBe("empty.md — 0 lines (end of file)")
  })

  it("reports end of file on the final window", () => {
    expect(
      formatTextWindow("note.md", {
        startLine: 3,
        endLine: 5,
        totalLines: 5,
      }),
    ).toBe("note.md — lines 3–5 of 5 (end of file)")
  })

  it("reports the next start_line on a mid-file window", () => {
    expect(
      formatTextWindow("note.md", {
        startLine: 1,
        endLine: 20,
        totalLines: 100,
      }),
    ).toBe("note.md — lines 1–20 of 100 (continue with start_line: 21)")
  })

  it("handles a single-line window", () => {
    expect(
      formatTextWindow("one.md", {
        startLine: 3,
        endLine: 3,
        totalLines: 10,
      }),
    ).toBe("one.md — lines 3–3 of 10 (continue with start_line: 4)")
  })

  it("handles endLine equal to totalLines as end of file", () => {
    expect(
      formatTextWindow("full.md", {
        startLine: 1,
        endLine: 1,
        totalLines: 1,
      }),
    ).toBe("full.md — lines 1–1 of 1 (end of file)")
  })
})

describe("formatDeleteResult", () => {
  it.each([
    {
      label: "a permanent delete",
      params: { path: "a.png", prunedFolderCount: 0 },
      expected: "Deleted a.png",
    },
    {
      label: "a trash move",
      params: { path: "a.png", prunedFolderCount: 0, trashLocation: ".trash/a.png" },
      expected: "Moved a.png to trash (.trash/a.png)",
    },
    {
      label: "a permanent delete that pruned one folder",
      params: { path: "x/a.png", prunedFolderCount: 1 },
      expected: "Deleted x/a.png (removed 1 empty folder)",
    },
    {
      label: "a trash move that pruned two folders",
      params: { path: "x/y/a.png", prunedFolderCount: 2, trashLocation: ".trash/x/y/a.png" },
      expected: "Moved x/y/a.png to trash (.trash/x/y/a.png) (removed 2 empty folders)",
    },
  ])("formats $label", ({ params, expected }) => {
    expect(formatDeleteResult(params)).toBe(expected)
  })
})

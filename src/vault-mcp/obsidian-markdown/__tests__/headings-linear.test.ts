import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { parseHeadings, type HeadingInfo } from "../headings.js"
import * as lineParsers from "../lines.js"
import { tasks } from "../tasks.js"
import {
  CHILD_DEADLINE_MS,
  CHILD_TEST_TIMEOUT_MS,
  TIMING_FLOOR_MS,
} from "./helpers/linear-timing.js"

type HeadingParser = (lines: readonly string[]) => HeadingInfo[]

/** Keeps the former suffix and boundary rules as a small-input oracle. */
const readLegacyHeadings = (
  source = readFileSync(new URL("../headings.ts", import.meta.url), "utf8"),
): HeadingParser => {
  const boundaryStart = source.indexOf("  const completedHeadings =")
  const boundaryEnd = source.indexOf("\n}", boundaryStart)

  if (boundaryStart < 0 || boundaryEnd < 0)
    throw new Error("heading boundary oracle anchor missing")
  const legacyPass = `return collectedHeadings.map((heading, index) => {
    const nextSameOrHigher = collectedHeadings.slice(index + 1).find(next => next.level <= heading.level);
    return { ...heading, bodyEndLine: nextSameOrHigher?.startLine ?? Math.max(heading.bodyStartLine, lastSectionEnd) };
  });`
  const legacySource = source.slice(0, boundaryStart) + legacyPass + source.slice(boundaryEnd)
  const closingSource = legacySource.replace(
    "stripClosingHashes(matchedText)",
    'matchedText.replace(/(?:^|[ \\t]+)#+[ \\t]*$/, "")',
  )

  if (closingSource === legacySource) throw new Error("closing-hash oracle anchor missing")
  const compiled = ts.transpileModule(closingSource, {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.CommonJS },
  }).outputText
  const result: unknown = runInNewContext(`${compiled}\n;exports.parseHeadings`, {
    exports: {},
    require: () => lineParsers,
  })

  if (typeof result !== "function") throw new Error("legacy heading parser could not be loaded")
  return (lines) => result(lines)
}

describe("heading traversal compatibility", () => {
  it("refuses to compare closing hashes when the frozen oracle substitution misses", () => {
    const source = readFileSync(new URL("../headings.ts", import.meta.url), "utf8")
    const missingAnchor = source.replace("stripClosingHashes(matchedText)", "matchedText")

    expect(missingAnchor).not.toBe(source)
    expect(() => readLegacyHeadings(missingAnchor)).toThrow(
      new Error("closing-hash oracle anchor missing"),
    )
  })

  it("preserves full heading ranges and task attribution over fixed-seed documents", () => {
    const legacy = readLegacyHeadings()
    // The generator advances one deterministic state for every choice.
    let state = 0x73a82f19
    const draw = (bound: number): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      return state % bound
    }
    const choices = [
      "# A",
      "## B ##",
      "###",
      "#### C #",
      "## Equal",
      "Title",
      "===",
      "---",
      "",
      "```",
      "~~~",
      "%%",
      "%% inline %%",
      "- [ ] Work",
      "- [ ] Other 📅 2026-01-02",
      "text",
      "# x\rtext",
      "# x\u2028text",
      "# 😀",
      "## v2#",
      "# a#b",
      "# a #b#",
      "# ##",
      "### ###",
    ]
    const count = Number(process.env.PARSER_CORPUS_CASES ?? 10_000)

    for (let index = 0; index < count; index += 1) {
      const lines = Array.from({ length: draw(24) }, () => choices[draw(choices.length)] ?? "")
      const expectedHeadings = legacy(lines)
      expect(parseHeadings(lines)).toEqual(expectedHeadings)
      const note = lines.join(index % 2 === 0 ? "\n" : "\r\n")
      const extracted = tasks.extractTasksFromBody(note)

      for (const task of extracted) {
        const expectedHeading = expectedHeadings.findLast(
          (heading) => heading.startLine < task.line - 1,
        )
        const sourceLine = lines[task.line - 1] ?? ""
        const standaloneTask = tasks.extractTasksFromBody(sourceLine)[0]

        expect(task).toEqual({
          ...standaloneTask,
          line: task.line,
          heading: expectedHeading?.text ?? null,
        })
      }
    }
  }, 30_000)

  it.each([
    { newline: "\n", label: "LF" },
    { newline: "\r\n", label: "CRLF" },
  ])("keeps word-attached hashes and strips whole hash texts in $label headings", ({ newline }) => {
    const lines = ["## v2#", "# a#b", "# a #b#", "# ##", "### ###"]
    const expectedHeadings = [
      { text: "v2#", level: 2, startLine: 0, bodyStartLine: 1, bodyEndLine: 1 },
      { text: "a#b", level: 1, startLine: 1, bodyStartLine: 2, bodyEndLine: 2 },
      { text: "a #b#", level: 1, startLine: 2, bodyStartLine: 3, bodyEndLine: 3 },
      { text: "", level: 1, startLine: 3, bodyStartLine: 4, bodyEndLine: 5 },
      { text: "", level: 3, startLine: 4, bodyStartLine: 5, bodyEndLine: 5 },
    ]
    const normalizedLines = lineParsers.splitIntoLines(lines.join(newline))

    expect(readLegacyHeadings()(normalizedLines)).toEqual(expectedHeadings)
    expect(parseHeadings(normalizedLines)).toEqual(expectedHeadings)
  })

  it("preserves empty, nested, setext, fence and comment boundaries exactly", () => {
    const lines = [
      "- [ ] Before",
      "# A",
      "- [ ] Under A",
      "Child",
      "---",
      "- [ ] Under Child",
      "```",
      "# hidden",
      "```",
      "##",
      "- [ ] Under empty",
      "# Last ##",
      "- [ ] Last task",
      "",
      "%% settings",
      "config",
      "%%",
      "",
    ]

    expect(parseHeadings(lines)).toEqual([
      { text: "A", level: 1, startLine: 1, bodyStartLine: 2, bodyEndLine: 11 },
      { text: "Child", level: 2, startLine: 3, bodyStartLine: 5, bodyEndLine: 9 },
      { text: "", level: 2, startLine: 9, bodyStartLine: 10, bodyEndLine: 11 },
      { text: "Last", level: 1, startLine: 11, bodyStartLine: 12, bodyEndLine: 13 },
    ])
    expect(
      tasks.extractTasksFromBody(lines.join("\n")).map(({ line, heading }) => ({ line, heading })),
    ).toEqual([
      { line: 1, heading: null },
      { line: 3, heading: "A" },
      { line: 6, heading: "Child" },
      { line: 11, heading: "" },
      { line: 13, heading: "Last" },
    ])
  })

  it(
    "bounds closing-hash and complete heading-task traversal adversaries in a child",
    () => {
      const headingsUrl = new URL("../headings.ts", import.meta.url).href
      const tasksUrl = new URL("../tasks.ts", import.meta.url).href
      const timingUrl = new URL("./helpers/linear-timing.ts", import.meta.url).href
      const output = execFileSync(
        process.execPath,
        [
          "--expose-gc",
          "--import",
          "tsx",
          "--input-type=module",
          "--eval",
          `
      import assert from 'node:assert/strict';
      import { parseHeadings } from ${JSON.stringify(headingsUrl)};
      import { tasks } from ${JSON.stringify(tasksUrl)};
      import { assertLinearGrowth, measureCpuMedians } from ${JSON.stringify(timingUrl)};
      const measurements=[];
      for (const variant of ['closing','traversal']) {
        const sizes = variant === 'closing' ? [2000000,4000000,8000000] : [16000,32000,64000];
        const medians=measureCpuMedians({sizes, prepareRun: size => {
          const input = variant === 'closing' ? '# x' + ' '.repeat(size) : '# a\\n'.repeat(size);
          return () => {
            const headings=parseHeadings(input.split('\\n'));
            if(variant === 'closing') assert.deepEqual(headings,[{text:'x',level:1,startLine:0,bodyStartLine:1,bodyEndLine:1}]);
            else assert.deepEqual(headings,Array.from({length:size},(_,index)=>({text:'a',level:1,startLine:index,bodyStartLine:index+1,bodyEndLine:index+1 === size ? size+1 : index+1})));
            assert.deepEqual(tasks.extractTasksFromBody(input), []);
          };
        }});
        assertLinearGrowth({label:variant, sizes, medians, floorMs:${TIMING_FLOOR_MS}});
        measurements.push({variant,sizes,medians});
      }
      process.stdout.write(JSON.stringify(measurements));
    `,
        ],
        { encoding: "utf8", timeout: CHILD_DEADLINE_MS, killSignal: "SIGKILL" },
      )

      const measurements: unknown = JSON.parse(output)

      expect(measurements).toEqual([
        {
          variant: "closing",
          sizes: [2_000_000, 4_000_000, 8_000_000],
          medians: [expect.any(Number), expect.any(Number), expect.any(Number)],
        },
        {
          variant: "traversal",
          sizes: [16_000, 32_000, 64_000],
          medians: [expect.any(Number), expect.any(Number), expect.any(Number)],
        },
      ])
      process.stdout.write(`Heading parser timings ${output}\n`)
    },
    CHILD_TEST_TIMEOUT_MS,
  )

  it(
    "bounds the search for a formula's end in a child",
    () => {
      const headingsUrl = new URL("../headings.ts", import.meta.url).href
      const timingUrl = new URL("./helpers/linear-timing.ts", import.meta.url).href
      const output = execFileSync(
        process.execPath,
        [
          "--expose-gc",
          "--import",
          "tsx",
          "--input-type=module",
          "--eval",
          `
      import assert from 'node:assert/strict';
      import { parseHeadings } from ${JSON.stringify(headingsUrl)};
      import { assertLinearGrowth, measureCpuMedians } from ${JSON.stringify(timingUrl)};
      // One line of dollar signs that does not close its formula, and many
      // opening lines with no closing line below them.
      const variants=[
        {variant:'dollar run',sizes:[4000000,8000000,16000000],buildLines:size=>['$$','$'.repeat(size)+'x']},
        {variant:'unclosed formulas',sizes:[50000,100000,200000],buildLines:size=>Array.from({length:size},()=>'$$ a')},
      ];
      const measurements=variants.map(({variant,sizes,buildLines})=>{
        const medians=measureCpuMedians({sizes, prepareRun: size => {
          const lines=buildLines(size);
          return () => assert.deepEqual(parseHeadings(lines),[]);
        }});
        assertLinearGrowth({label:variant, sizes, medians, floorMs:${TIMING_FLOOR_MS}});
        return {variant,sizes,medians};
      });
      process.stdout.write(JSON.stringify(measurements));
    `,
        ],
        { encoding: "utf8", timeout: CHILD_DEADLINE_MS, killSignal: "SIGKILL" },
      )

      const measurements: unknown = JSON.parse(output)

      expect(measurements).toEqual([
        {
          variant: "dollar run",
          sizes: [4_000_000, 8_000_000, 16_000_000],
          medians: [expect.any(Number), expect.any(Number), expect.any(Number)],
        },
        {
          variant: "unclosed formulas",
          sizes: [50_000, 100_000, 200_000],
          medians: [expect.any(Number), expect.any(Number), expect.any(Number)],
        },
      ])
      process.stdout.write(`Formula search timings ${output}\n`)
    },
    CHILD_TEST_TIMEOUT_MS,
  )
})

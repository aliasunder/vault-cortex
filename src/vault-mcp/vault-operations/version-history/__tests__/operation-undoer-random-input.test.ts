import * as fc from "fast-check"
import { DateTime } from "luxon"
import { expect, it, onTestFinished, vi } from "vitest"
import {
  DISK_PROPERTY_TIMEOUT_MS,
  fixedRuns,
} from "../../../obsidian-markdown/__tests__/helpers/property-test-settings.js"
import { links } from "../../../obsidian-markdown/links.js"
import { stubRenameWait } from "../../__tests__/helpers/stub-rename-wait.js"
import { createUndoVault } from "./helpers/create-undo-vault.js"
import type { UndoVault } from "./helpers/create-undo-vault.js"

// helpers/stub-rename-wait.ts stubs the wait of a letter-case rename
vi.mock("node:timers/promises", { spy: true })

// Two names occur in two folders, so bare links become ambiguous, and `a.md` makes
// letter-case renames
const pathArbitrary = fc.constantFrom("A.md", "a.md", "B.md", "Sub/A.md", "Sub/C.md", "Sub/B.md")

const lineArbitrary = fc.constantFrom(
  "[[A]]",
  "[[Sub/A|alias]]",
  "![[B#Part]]",
  "[text](Sub/C.md)",
  "[up](../A.md)",
  "#one and #two",
  "#one/nested",
  "plain text",
  "",
)
const textArbitrary = fc
  .record({
    tags: fc.constantFrom("", "---\ntags: [one, two]\n---\n", '---\r\nup: "[[A]]"\r\n---\r\n'),
    lines: fc.array(lineArbitrary, { maxLength: 4 }),
    lineBreak: fc.constantFrom("\n", "\r\n"),
  })
  .map(({ tags, lines, lineBreak }) => tags + lines.join(lineBreak))

type VaultCall = (vault: UndoVault) => Promise<string>

const callArbitrary: fc.Arbitrary<VaultCall> = fc.oneof(
  fc.tuple(pathArbitrary, textArbitrary).map(([path, text]): VaultCall => {
    return (vault) => vault.writeNote(path, text)
  }),
  pathArbitrary.map(
    (path): VaultCall =>
      (vault) =>
        vault.deleteNote(path),
  ),
  {
    weight: 3,
    arbitrary: fc.tuple(pathArbitrary, pathArbitrary).map(([oldPath, newPath]): VaultCall => {
      return (vault) => vault.move(oldPath, newPath)
    }),
  },
  fc.constantFrom({ from: "one", to: "two" }, { from: "two", to: "one" }).map(
    (rename): VaultCall =>
      (vault) =>
        vault.renameTag(rename),
  ),
)

/** Runs a call that the vault may refuse, such as a move onto a taken path. */
const runIfPossible = async (vault: UndoVault, call: VaultCall): Promise<string | null> => {
  try {
    return await call(vault)
  } catch {
    // A refused call changes nothing, which the comparison below would show
    return null
  }
}

it(
  "takes back any calls newest first, each to the vault from before it, byte for byte",
  async () => {
    stubRenameWait()
    // An undo asks whether a note was written after the operation started. Every
    // operation here starts after the files' real times, so none was.
    vi.useFakeTimers({ toFake: ["Date"], now: DateTime.now().plus({ hours: 1 }).toMillis() })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const undoneActions = new Set<string>()

    await fc.assert(
      fc.asyncProperty(
        fc.dictionary(pathArbitrary, textArbitrary, { noNullPrototype: true, maxKeys: 5 }),
        fc.array(callArbitrary, { minLength: 1, maxLength: 8 }),
        async (files, calls) => {
          // A device that ignores letter case cannot hold both
          fc.pre(!("A.md" in files && "a.md" in files))
          const vault = await createUndoVault(files)
          const steps: { operationId: string; vaultBefore: Record<string, string> }[] = []

          for (const call of calls) {
            const vaultBefore = await vault.readVault()
            const operationId = await runIfPossible(vault, call)

            if (operationId) steps.push({ operationId, vaultBefore })
            else expect(await vault.readVault()).toEqual(vaultBefore)
          }

          for (const { operationId, vaultBefore } of steps.toReversed()) {
            if (operationId === "nothing recorded") continue
            const { undone, notUndone } = await vault.undo(operationId)
            for (const { action } of undone) undoneActions.add(action)

            expect(notUndone).toEqual([])
            expect(await vault.readVault()).toEqual(vaultBefore)
          }
        },
      ),
      fixedRuns(60),
    )

    // Every kind of undo was reached
    expect([...undoneActions].toSorted()).toEqual([
      "created_again",
      "deleted",
      "moved_back",
      "text_restored",
    ])
  },
  DISK_PROPERTY_TIMEOUT_MS,
)

/** Paths that notes made after a move can get. Several share a name with a note of
 *  the vault, so a bare link can lead to the new one. */
const laterPathArbitrary = fc.constantFrom("A.md", "B.md", "C.md", "Sub/B.md", "Sub/Deep/C.md")

/** The note that each line's link leads to; null for a line with none. */
const findTargetsByLine = (vaultNow: Record<string, string>, path: string): (string | null)[] => {
  const allPaths = Object.keys(vaultNow)
  const lines = (vaultNow[path] ?? "").split("\n")
  return lines.map((line) => {
    const target = links.extractFromBody(line).at(0)

    if (target === undefined) return null
    const linkedFile = links.resolveNoteOrAsset({
      target,
      sourcePath: path,
      allPaths,
      allAssetPaths: [],
    })
    return linkedFile?.path ?? null
  })
}

it(
  "leads every link to the same note after the undo of a move, also when notes were made since",
  async () => {
    let checkedLinks = 0

    await fc.assert(
      fc.asyncProperty(
        fc.dictionary(
          pathArbitrary,
          fc.array(lineArbitrary, { maxLength: 4 }).map((lines) => lines.join("\n")),
          { noNullPrototype: true, minKeys: 2, maxKeys: 5 },
        ),
        fc.nat(4),
        fc.constantFrom("New.md", "Sub/Deep/A.md", "D/B.md"),
        fc.array(laterPathArbitrary, { maxLength: 2 }),
        async (files, movedIndex, newPath, laterPaths) => {
          // Its name differs from a later note's only in letter case
          fc.pre(!("a.md" in files))
          const paths = Object.keys(files)
          const oldPath = paths[movedIndex % paths.length] ?? "A.md"
          const vault = await createUndoVault(files)
          const vaultBefore = await vault.readVault()
          const moveId = await vault.move(oldPath, newPath)
          const freePaths = laterPaths.filter((path) => path !== oldPath && !(path in files))
          for (const path of freePaths) await vault.writeOutside(path, "made since")
          const vaultBeforeUndo = await vault.readVault()

          await vault.undo(moveId)

          const vaultAfter = await vault.readVault()
          for (const path of paths) {
            const targetsBefore = findTargetsByLine(vaultBefore, path)
            const pathBeforeUndo = path === oldPath ? newPath : path
            const targetsBeforeUndo = findTargetsByLine(vaultBeforeUndo, pathBeforeUndo)
            // A saved note ends in a line break, so it can have a line more
            const targetsAfter = findTargetsByLine(vaultAfter, path).slice(0, targetsBefore.length)

            // A new note can take a link by its name alone, before any undo
            const isStillRight = (target: string | null, lineIndex: number): boolean => {
              const targetNow = targetsBeforeUndo[lineIndex]
              return target !== null && target === (targetNow === newPath ? oldPath : targetNow)
            }
            const rightTargets = targetsBefore.map((target, lineIndex) => {
              return isStillRight(target, lineIndex) ? target : targetsAfter[lineIndex]
            })
            checkedLinks += targetsBefore.filter(isStillRight).length
            expect({ path, targets: targetsAfter }).toEqual({ path, targets: rightTargets })
          }
        },
      ),
      fixedRuns(150),
    )

    expect(checkedLinks).toBeGreaterThan(200)
  },
  DISK_PROPERTY_TIMEOUT_MS,
)

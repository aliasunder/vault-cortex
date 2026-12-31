import { describe, it, expect, onTestFinished } from "vitest"
import { readFile, writeFile, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"
import {
  isOtherWriteInsideFolder,
  withFileLock,
  withExclusiveFileLock,
  withExclusiveMultiFileLock,
} from "../file-write-lock.js"

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe("withFileLock", () => {
  const testDir = join(tmpdir(), `file-write-lock-${randomUUID()}`)

  const counterPath = join(testDir, "counter.txt")

  const setup = async (): Promise<void> => {
    await mkdir(testDir, { recursive: true })
  }

  const teardown = async (): Promise<void> => {
    await rm(testDir, { recursive: true, force: true })
  }

  it("serializes concurrent operations on the same key", async () => {
    await setup()
    try {
      await writeFile(counterPath, "0", "utf8")

      // Without serialization, all 5 would read "0", increment to "1", and
      // write "1" — last write wins, final value is 1. With the lock, each
      // reads the previous write's result, so the final value is 5.
      await Promise.all(
        Array.from({ length: 5 }, () =>
          withFileLock(counterPath, async () => {
            const current = Number(await readFile(counterPath, "utf8"))
            await writeFile(counterPath, String(current + 1), "utf8")
          }),
        ),
      )

      const finalValue = await readFile(counterPath, "utf8")
      expect(finalValue).toBe("5")
    } finally {
      await teardown()
    }
  })

  it("allows concurrent operations on different keys", async () => {
    await setup()
    try {
      const pathA = join(testDir, "a.txt")
      const pathB = join(testDir, "b.txt")
      await writeFile(pathA, "0", "utf8")
      await writeFile(pathB, "0", "utf8")

      await Promise.all([
        withFileLock(pathA, async () => {
          await delay(20)
          await writeFile(pathA, "done-a", "utf8")
        }),
        withFileLock(pathB, async () => {
          await delay(20)
          await writeFile(pathB, "done-b", "utf8")
        }),
      ])

      expect(await readFile(pathA, "utf8")).toBe("done-a")
      expect(await readFile(pathB, "utf8")).toBe("done-b")
    } finally {
      await teardown()
    }
  })

  it("does not block subsequent operations when one fails", async () => {
    const key = join(testDir, "fail-then-succeed")

    const failedWrite = withFileLock(key, async () => {
      throw new Error("intentional failure")
    })
    await expect(failedWrite).rejects.toThrow(new Error("intentional failure"))

    const result = await withFileLock(key, async () => "recovered")
    expect(result).toBe("recovered")
  })

  it("propagates the operation error to the caller", async () => {
    const key = join(testDir, "propagate-error")

    const promise = withFileLock(key, async () => {
      throw new Error("operation failed")
    })

    await expect(promise).rejects.toThrow(new Error("operation failed"))
  })

  it("returns the operation result", async () => {
    const key = join(testDir, "return-value")

    const result = await withFileLock(key, async () => 42)
    expect(result).toBe(42)
  })

  it("preserves operation order for the same key", async () => {
    const executionOrder: number[] = []

    // Queue 3 operations with decreasing delays: op1 sleeps 20ms, op2 sleeps
    // 10ms, op3 sleeps 0ms. Without serialization all three start immediately,
    // so op3 finishes first → [3, 2, 1]. With the lock each runs in queue
    // order, so the result is always [1, 2, 3].
    const operations = [1, 2, 3].map((order) =>
      withFileLock("order-test", async () => {
        await delay((3 - order) * 10)
        executionOrder.push(order)
      }),
    )

    await Promise.all(operations)
    expect(executionOrder).toEqual([1, 2, 3])
  })

  it("canonicalizes paths so equivalent paths with different segments share the same lock", async () => {
    await setup()
    try {
      await writeFile(counterPath, "0", "utf8")

      // Build a string-different path that resolves to the same file:
      // "/dir/phantom/../counter.txt" vs "/dir/counter.txt".
      // resolve() in withFileLock must collapse them to the same lock
      // key, otherwise the two operations race and the final value would
      // be "1" instead of "2".
      const redundantPath = `${testDir}/phantom/../counter.txt`

      await Promise.all([
        withFileLock(redundantPath, async () => {
          const current = Number(await readFile(counterPath, "utf8"))
          await writeFile(counterPath, String(current + 1), "utf8")
        }),
        withFileLock(counterPath, async () => {
          const current = Number(await readFile(counterPath, "utf8"))
          await writeFile(counterPath, String(current + 1), "utf8")
        }),
      ])

      const finalValue = await readFile(counterPath, "utf8")
      expect(finalValue).toBe("2")
    } finally {
      await teardown()
    }
  })
})

describe("withExclusiveFileLock", () => {
  const testDir = join(tmpdir(), `exclusive-lock-${randomUUID()}`)

  it("rejects immediately when a write is already in progress on the same file", async () => {
    const filePath = join(testDir, "busy.txt")

    // Hold the lock for 50ms so the second call arrives while it's held.
    const firstWrite = withExclusiveFileLock(filePath, async () => {
      await delay(50)
      return "first"
    })

    // The second call should throw synchronously — no waiting.
    expect(() => withExclusiveFileLock(filePath, async () => "second")).toThrow(
      new Error("concurrent write in progress"),
    )

    // The first write should still complete successfully.
    const result = await firstWrite
    expect(result).toBe("first")
  })

  it("allows a write after the previous one completes", async () => {
    const filePath = join(testDir, "sequential.txt")

    const first = await withExclusiveFileLock(filePath, async () => "first")
    expect(first).toBe("first")

    const second = await withExclusiveFileLock(filePath, async () => "second")
    expect(second).toBe("second")
  })

  it("allows concurrent writes to different files", async () => {
    const pathA = join(testDir, "a.txt")
    const pathB = join(testDir, "b.txt")

    const [resultA, resultB] = await Promise.all([
      withExclusiveFileLock(pathA, async () => {
        await delay(20)
        return "a"
      }),
      withExclusiveFileLock(pathB, async () => {
        await delay(20)
        return "b"
      }),
    ])

    expect(resultA).toBe("a")
    expect(resultB).toBe("b")
  })

  it("releases the lock when the operation fails", async () => {
    const filePath = join(testDir, "fail-release.txt")

    await expect(
      withExclusiveFileLock(filePath, async () => {
        throw new Error("boom")
      }),
    ).rejects.toThrow(new Error("boom"))

    // Lock should be released — a new write should succeed.
    const result = await withExclusiveFileLock(filePath, async () => "recovered")
    expect(result).toBe("recovered")
  })

  it("returns the operation result", async () => {
    const filePath = join(testDir, "result.txt")
    const result = await withExclusiveFileLock(filePath, async () => 42)
    expect(result).toBe(42)
  })

  it("canonicalizes paths so equivalent paths share the same lock", async () => {
    const filePath = join(testDir, "canon.txt")
    const redundantPath = `${testDir}/phantom/../canon.txt`

    const firstWrite = withExclusiveFileLock(filePath, async () => {
      await delay(50)
      return "first"
    })

    // The redundant path resolves to the same file — should fail.
    expect(() => withExclusiveFileLock(redundantPath, async () => "second")).toThrow(
      new Error("concurrent write in progress"),
    )

    await firstWrite
  })
})

describe("withExclusiveMultiFileLock", () => {
  const testDir = join(tmpdir(), `multi-lock-${randomUUID()}`)

  it("locks every path for the duration of the operation", async () => {
    const pathA = join(testDir, "a.txt")
    const pathB = join(testDir, "b.txt")

    const multiWrite = withExclusiveMultiFileLock([pathA, pathB], async () => {
      await delay(50)
      return "multi"
    })

    expect(() => withExclusiveFileLock(pathA, async () => "a")).toThrow(
      new Error("concurrent write in progress"),
    )
    expect(() => withExclusiveFileLock(pathB, async () => "b")).toThrow(
      new Error("concurrent write in progress"),
    )

    expect(await multiWrite).toBe("multi")
  })

  it("rejects without locking anything when any path is already busy", async () => {
    const busyPath = join(testDir, "busy.txt")
    const freePath = join(testDir, "free.txt")

    const holdBusyPath = withExclusiveFileLock(busyPath, async () => {
      await delay(50)
      return "busy"
    })

    expect(() => withExclusiveMultiFileLock([freePath, busyPath], async () => "multi")).toThrow(
      new Error("concurrent write in progress"),
    )

    // All-or-nothing: the failed acquisition must not have locked freePath.
    const freeResult = await withExclusiveFileLock(freePath, async () => "still free")
    expect(freeResult).toBe("still free")

    expect(await holdBusyPath).toBe("busy")
  })

  it("releases every path when the operation completes", async () => {
    const pathA = join(testDir, "release-a.txt")
    const pathB = join(testDir, "release-b.txt")

    const multiWrite = withExclusiveMultiFileLock([pathA, pathB], async () => "first")
    // Prove the locks were actually acquired — otherwise "released after" would
    // pass vacuously if the lock never registered anything.
    expect(() => withExclusiveFileLock(pathA, async () => "held")).toThrow(
      new Error("concurrent write in progress"),
    )
    expect(await multiWrite).toBe("first")

    expect(await withExclusiveFileLock(pathA, async () => "a")).toBe("a")
    expect(await withExclusiveFileLock(pathB, async () => "b")).toBe("b")
  })

  it("releases every path when the operation fails", async () => {
    const pathA = join(testDir, "fail-a.txt")
    const pathB = join(testDir, "fail-b.txt")

    const multiWrite = withExclusiveMultiFileLock([pathA, pathB], async () => {
      throw new Error("boom")
    })
    // Prove the locks were actually acquired before the operation rejected —
    // the operation is deferred to a microtask, so this synchronous check runs
    // while the locks are still held.
    expect(() => withExclusiveFileLock(pathA, async () => "held")).toThrow(
      new Error("concurrent write in progress"),
    )
    await expect(multiWrite).rejects.toThrow(new Error("boom"))

    expect(await withExclusiveFileLock(pathA, async () => "a")).toBe("a")
    expect(await withExclusiveFileLock(pathB, async () => "b")).toBe("b")
  })

  it("rejects an overlapping multi-file lock and allows a disjoint one", async () => {
    const pathA = join(testDir, "overlap-a.txt")
    const pathB = join(testDir, "overlap-b.txt")
    const pathC = join(testDir, "overlap-c.txt")
    const pathD = join(testDir, "overlap-d.txt")

    const multiWrite = withExclusiveMultiFileLock([pathA, pathB], async () => {
      await delay(50)
      return "first"
    })

    // [pathB, pathC] shares pathB with the in-flight lock — rejected.
    expect(() => withExclusiveMultiFileLock([pathB, pathC], async () => "overlap")).toThrow(
      new Error("concurrent write in progress"),
    )

    // [pathC, pathD] shares nothing — runs concurrently.
    const disjointResult = await withExclusiveMultiFileLock([pathC, pathD], async () => "disjoint")
    expect(disjointResult).toBe("disjoint")

    expect(await multiWrite).toBe("first")
  })

  it("rejects when a serializing lock is in flight on any member path", async () => {
    const memberPath = join(testDir, "serialized-member.txt")
    const otherPath = join(testDir, "serialized-other.txt")

    const serializingWrite = withFileLock(memberPath, async () => {
      await delay(50)
      return "serialized"
    })

    expect(() => withExclusiveMultiFileLock([otherPath, memberPath], async () => "multi")).toThrow(
      new Error("concurrent write in progress"),
    )

    expect(await serializingWrite).toBe("serialized")
  })

  it("queues a serializing lock behind the multi-file lock on a member path", async () => {
    const fixtureDir = join(tmpdir(), `multi-queue-${randomUUID()}`)
    await mkdir(fixtureDir, { recursive: true })
    onTestFinished(async () => {
      await rm(fixtureDir, { recursive: true, force: true })
    })

    const counterPath = join(fixtureDir, "counter.txt")
    const otherPath = join(fixtureDir, "other.txt")
    await writeFile(counterPath, "0", "utf8")

    // The delay makes a lost update detectable: without queueing, the
    // serializing write would read "0" while the multi write is still
    // sleeping, and the final value would be "1" instead of "2".
    const multiWrite = withExclusiveMultiFileLock([counterPath, otherPath], async () => {
      const current = Number(await readFile(counterPath, "utf8"))
      await delay(20)
      await writeFile(counterPath, String(current + 1), "utf8")
    })
    const serializingWrite = withFileLock(counterPath, async () => {
      const current = Number(await readFile(counterPath, "utf8"))
      await writeFile(counterPath, String(current + 1), "utf8")
    })

    await Promise.all([multiWrite, serializingWrite])

    expect(await readFile(counterPath, "utf8")).toBe("2")
  })

  it("collapses duplicate and equivalent paths to a single lock", async () => {
    const canonicalPath = join(testDir, "canon.txt")
    const redundantPath = `${testDir}/phantom/../canon.txt`

    // Duplicate redundant forms of the same file must not self-conflict…
    // Only redundant forms go in the list, so the canonical-form check below
    // can pass only if the lock canonicalized them — not because the canonical
    // path was locked literally.
    const multiWrite = withExclusiveMultiFileLock([redundantPath, redundantPath], async () => {
      await delay(50)
      return "ran"
    })

    // …and while held, the canonical form is locked.
    expect(() => withExclusiveFileLock(canonicalPath, async () => "second")).toThrow(
      new Error("concurrent write in progress"),
    )

    expect(await multiWrite).toBe("ran")
  })

  it("returns the operation result", async () => {
    const pathA = join(testDir, "result-a.txt")
    const pathB = join(testDir, "result-b.txt")

    const result = await withExclusiveMultiFileLock([pathA, pathB], async () => 42)
    expect(result).toBe(42)
  })

  it("registers every lock before the operation's first statement runs", async () => {
    const filePath = join(testDir, "pre-registered.txt")
    const operationEvents: string[] = []

    const multiWrite = withExclusiveMultiFileLock([filePath], async () => {
      operationEvents.push("operation started")
      return "done"
    })

    // Synchronously after invocation the lock must already be held while the
    // operation body has not run — if the operation started before its keys
    // registered, its synchronous prefix could re-enter another lock helper
    // on the same paths and observe them as unlocked.
    expect(() => withExclusiveFileLock(filePath, async () => "x")).toThrow(
      new Error("concurrent write in progress"),
    )
    expect(operationEvents).toEqual([])

    expect(await multiWrite).toBe("done")
    expect(operationEvents).toEqual(["operation started"])
  })
})

describe("case- and normalization-folded lock keys", () => {
  const testDir = join(tmpdir(), `folded-keys-${randomUUID()}`)

  it("serializes two casings of the same path in queue order", async () => {
    const executionOrder: number[] = []

    // The first operation sleeps; the second doesn't. If the two casings got
    // distinct lock keys the second would run concurrently and finish first
    // ([2, 1]) — sharing a key forces queue order ([1, 2]).
    const upperCaseWrite = withFileLock(join(testDir, "Note.md"), async () => {
      await delay(20)
      executionOrder.push(1)
    })
    const lowerCaseWrite = withFileLock(join(testDir, "note.md"), async () => {
      executionOrder.push(2)
    })

    await Promise.all([upperCaseWrite, lowerCaseWrite])
    expect(executionOrder).toEqual([1, 2])
  })

  it("rejects a fail-fast lock while another casing of the path is held", async () => {
    const heldWrite = withExclusiveFileLock(join(testDir, "Busy Note.md"), async () => {
      await delay(50)
      return "held"
    })

    expect(() => withExclusiveFileLock(join(testDir, "busy note.md"), async () => "x")).toThrow(
      new Error("concurrent write in progress"),
    )

    expect(await heldWrite).toBe("held")
  })

  it("rejects a fail-fast lock while the NFD spelling of the held NFC path is in flight", async () => {
    // "é" as one precomposed code point (NFC) vs "e" + combining acute (NFD)
    // — one file on macOS APFS, so the two spellings must share a lock key.
    // Escapes rather than literals: an editor or formatter could silently
    // re-normalize two visually identical literals into one form and make
    // this test vacuous.
    const nfcPath = join(testDir, "caf\u00e9.md")
    const nfdPath = join(testDir, "cafe\u0301.md")

    const heldWrite = withExclusiveFileLock(nfcPath, async () => {
      await delay(50)
      return "held"
    })

    expect(() => withExclusiveFileLock(nfdPath, async () => "x")).toThrow(
      new Error("concurrent write in progress"),
    )

    expect(await heldWrite).toBe("held")
  })

  it("rejects a fail-fast lock while the final-sigma spelling of the held normal-sigma path is in flight", async () => {
    // Greek final sigma (U+03C2) lowercases to itself, so a bare toLowerCase
    // would never fold it into normal sigma (U+03C3) — Unicode case folding
    // (and case-folding filesystems) treat the two as one name. Escapes, not
    // literals, so the two spellings stay visibly distinct in source.
    const normalSigmaPath = join(testDir, "λόγο\u03c3.md")
    const finalSigmaPath = join(testDir, "λόγο\u03c2.md")

    const heldWrite = withExclusiveFileLock(normalSigmaPath, async () => {
      await delay(50)
      return "held"
    })

    expect(() => withExclusiveFileLock(finalSigmaPath, async () => "x")).toThrow(
      new Error("concurrent write in progress"),
    )

    expect(await heldWrite).toBe("held")
  })

  it("still allows concurrent locks on genuinely different names", async () => {
    const heldWrite = withExclusiveFileLock(join(testDir, "First.md"), async () => {
      await delay(20)
      return "first"
    })

    const differentNameResult = await withExclusiveFileLock(
      join(testDir, "Second.md"),
      async () => "second",
    )

    expect(differentNameResult).toBe("second")
    expect(await heldWrite).toBe("first")
  })

  it("collapses two casings of one path in a multi-file lock to a single key", async () => {
    // Both casings in one lock set must dedupe to one key rather than
    // self-conflict, and while held, a third casing is locked out.
    const multiWrite = withExclusiveMultiFileLock(
      [join(testDir, "Moved.md"), join(testDir, "moved.md")],
      async () => {
        await delay(50)
        return "moved"
      },
    )

    expect(() => withExclusiveFileLock(join(testDir, "MOVED.MD"), async () => "x")).toThrow(
      new Error("concurrent write in progress"),
    )

    expect(await multiWrite).toBe("moved")
  })
})

describe("isOtherWriteInsideFolder", () => {
  const folderPath = join(tmpdir(), `other-write-${randomUUID()}`, "Old")

  it.each([
    { label: "a file in the folder", lockedPath: join(folderPath, "a.md"), expected: true },
    { label: "a file in a subfolder", lockedPath: join(folderPath, "Sub", "a.md"), expected: true },
    {
      label: "a file in another casing of the folder",
      lockedPath: join(dirname(folderPath), "OLD", "a.md"),
      expected: true,
    },
    { label: "the folder's own path", lockedPath: folderPath, expected: false },
    {
      label: "a file in a folder whose name starts the same way",
      lockedPath: join(`${folderPath}er`, "a.md"),
      expected: false,
    },
  ])("answers $expected while $label is locked", async ({ lockedPath, expected }) => {
    const answer = await withExclusiveFileLock(lockedPath, async () => {
      return isOtherWriteInsideFolder({ folderPath, ownLockedPaths: [] })
    })

    expect(answer).toBe(expected)
  })

  it("leaves out the paths the caller holds, and finds another one beside them", async () => {
    const heldPath = join(folderPath, "Held.md")

    const answers = await withExclusiveFileLock(heldPath, async () => {
      const ownLockedPaths = [join(folderPath, "held.md")]
      const whileOnlyHeld = isOtherWriteInsideFolder({ folderPath, ownLockedPaths })
      const whileOtherLocked = await withFileLock(join(folderPath, "other.md"), async () => {
        return isOtherWriteInsideFolder({ folderPath, ownLockedPaths })
      })
      return { whileOnlyHeld, whileOtherLocked }
    })

    expect(answers).toEqual({ whileOnlyHeld: false, whileOtherLocked: true })
  })

  it("forgets a write once it has settled", async () => {
    await withExclusiveFileLock(join(folderPath, "a.md"), async () => "saved")

    expect(isOtherWriteInsideFolder({ folderPath, ownLockedPaths: [] })).toBe(false)
  })
})

describe("cross-mode interaction", () => {
  const testDir = join(tmpdir(), `cross-mode-${randomUUID()}`)

  it("exclusive lock rejects when a serializing lock is held on the same file", async () => {
    const filePath = join(testDir, "cross.txt")

    const serializingWrite = withFileLock(filePath, async () => {
      await delay(50)
      return "serialized"
    })

    // Exclusive call should see the serializing lock and reject.
    expect(() => withExclusiveFileLock(filePath, async () => "exclusive")).toThrow(
      new Error("concurrent write in progress"),
    )

    await serializingWrite
  })

  it("serializing lock queues behind an exclusive lock on the same file", async () => {
    const fixtureDir = join(tmpdir(), `cross-queue-${randomUUID()}`)
    await mkdir(fixtureDir, { recursive: true })
    onTestFinished(async () => {
      await rm(fixtureDir, { recursive: true, force: true })
    })

    const counterPath = join(fixtureDir, "cross-queue.txt")
    await writeFile(counterPath, "0", "utf8")

    const filePath = join(fixtureDir, "cross-queue.txt")

    const exclusiveWrite = withExclusiveFileLock(filePath, async () => {
      const current = Number(await readFile(counterPath, "utf8"))
      await writeFile(counterPath, String(current + 1), "utf8")
    })

    // Serializing call should queue behind the exclusive lock and run after.
    const serializingWrite = withFileLock(filePath, async () => {
      const current = Number(await readFile(counterPath, "utf8"))
      await writeFile(counterPath, String(current + 1), "utf8")
    })

    await Promise.all([exclusiveWrite, serializingWrite])

    const finalValue = await readFile(counterPath, "utf8")
    expect(finalValue).toBe("2")
  })
})

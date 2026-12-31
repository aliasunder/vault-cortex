import { describe, expect, it } from "vitest"
import { createOperationsInUse } from "../operations-in-use.js"

describe("operations in use", () => {
  it("holds an operation until its work ends, and returns what the work returns", async () => {
    const operationsInUse = createOperationsInUse()
    const { promise: workEnds, resolve: endWork } = Promise.withResolvers<string>()

    const work = operationsInUse.holdWhile("rename", () => workEnds)
    const whileRunning = { isHeld: operationsInUse.has("rename"), held: operationsInUse.list() }
    endWork("done")

    await expect(work).resolves.toBe("done")
    expect(whileRunning).toEqual({ isHeld: true, held: ["rename"] })
    expect(operationsInUse.has("rename")).toBe(false)
    expect(operationsInUse.list()).toEqual([])
  })

  it("lets go of an operation whose work failed", async () => {
    const operationsInUse = createOperationsInUse()
    const failure = new Error("the disk is full")

    await expect(operationsInUse.holdWhile("rename", () => Promise.reject(failure))).rejects.toBe(
      failure,
    )

    expect(operationsInUse.list()).toEqual([])
  })

  it("refuses an operation that is held, starts no work, and leaves the first hold", async () => {
    const operationsInUse = createOperationsInUse()
    const { promise: workEnds, resolve: endWork } = Promise.withResolvers<undefined>()
    const firstWork = operationsInUse.holdWhile("rename", () => workEnds)
    const startedWork: string[] = []

    const secondWork = operationsInUse.holdWhile("rename", async () => {
      startedWork.push("second")
    })

    await expect(secondWork).rejects.toThrow(
      new Error('operation "rename" is still running or being undone'),
    )
    expect(startedWork).toEqual([])
    expect(operationsInUse.list()).toEqual(["rename"])
    endWork(undefined)
    await firstWork
  })
})

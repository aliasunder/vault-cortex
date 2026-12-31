/** The operations that no limit of version history may remove now.
 *  - A tool call that still runs. The size limit could otherwise remove its first
 *    changes while it records its last ones, and an undo would miss those files
 *    without a word.
 *  - An operation an undo is reading. The undo records a new version of each file,
 *    so it could otherwise push out the texts it still has to put back.
 *
 *  They are held in memory, because no call outlives the server. */

export type OperationsInUse = Readonly<{
  /** Holds an operation until `work` ends, also when it fails. Rejects, without
   *  starting `work`, when the operation is held already. */
  holdWhile: <T>(operationId: string, work: () => Promise<T>) => Promise<T>
  /** Throws when the operation is held. */
  assertNotInUse: (operationId: string) => void
  list: () => string[]
}>

export const createOperationsInUse = (): OperationsInUse => {
  const operationIds = new Set<string>()

  const assertNotInUse: OperationsInUse["assertNotInUse"] = (operationId) => {
    if (operationIds.has(operationId)) {
      throw new Error(`operation "${operationId}" is still running or being undone`)
    }
  }

  return {
    holdWhile: async (operationId, work) => {
      assertNotInUse(operationId)
      operationIds.add(operationId)
      try {
        return await work()
      } finally {
        operationIds.delete(operationId)
      }
    },
    assertNotInUse,
    list: () => [...operationIds],
  }
}

/** Awaits a call that must reject and returns what it rejected with, so a test
 *  can assert on more than the message. */
export const captureRejection = async (pending: Promise<unknown>): Promise<unknown> => {
  try {
    await pending
  } catch (error) {
    return error
  }
  throw new Error("expected the call to reject, but it resolved")
}

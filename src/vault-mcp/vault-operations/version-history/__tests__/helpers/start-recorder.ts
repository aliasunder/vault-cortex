import type { ChangeRecorder } from "../../change-recorder.js"
import type { OperationSource } from "../../history-recorder.js"
import type { VersionHistory } from "../../version-history.js"

/** The recorder of a call that has ended already, so a test can record one change
 *  after another, and the limits can remove the operation like any finished one.
 *  runOperation starts the call before it returns, so the recorder is there at
 *  once. */
export const startRecorder = (
  history: Pick<VersionHistory, "runOperation">,
  source: OperationSource,
): ChangeRecorder => {
  const recorders: ChangeRecorder[] = []
  void history.runOperation(source, async (changeRecorder) => {
    recorders.push(changeRecorder)
  })
  const [recorder] = recorders

  if (!recorder) throw new Error("runOperation did not start the call at once")
  return recorder
}

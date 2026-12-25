/** Recognises a captured registerTool or registerPrompt call by the three
 *  arguments the SDK server takes. */

export type RegistrationCall = [
  name: string,
  config: object,
  handler: (...args: unknown[]) => Promise<unknown>,
]

export const isRegistrationCall = (call: ReadonlyArray<unknown>): call is RegistrationCall => {
  const [name, config, handler] = call

  return (
    typeof name === "string" &&
    typeof config === "object" &&
    config !== null &&
    typeof handler === "function"
  )
}

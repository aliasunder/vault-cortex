import * as clack from "@clack/prompts"

export type SelectOption<Value extends string = string> = {
  value: Value
  label: string
  hint?: string
}

type Spinner = {
  start: (message: string) => void
  stop: (message: string) => void
}

/**
 * The prompt surface every command depends on. The real implementation wraps
 * @clack/prompts; tests inject a scripted stub, so this is the only module
 * that touches stdin.
 */
export type Prompts = {
  /** Whether standard input is a terminal, where someone can answer a question. */
  inputIsTerminal: () => boolean
  intro: (message: string) => void
  outro: (message: string) => void
  /**
   * Print plain text with no clack framing. Used for the Connect
   * instructions: a clack note box hard-wraps long lines behind a "│ "
   * border, which corrupts a copied command — plain output lets the terminal
   * soft-wrap instead, keeping commands and tokens copyable.
   */
  print: (message: string) => void
  log: (message: string) => void
  /** Like log, with a green mark that makes the line stand out. */
  success: (message: string) => void
  warn: (message: string) => void
  error: (message: string) => void
  /** Resolves to one of the options' values, typed as their union. */
  select: <Value extends string>(
    message: string,
    options: SelectOption<Value>[],
    initialValue: Value,
  ) => Promise<Value>
  /**
   * Zero-or-more chooser (space toggles, enter submits). Always optional —
   * submitting with nothing selected resolves to an empty array, so callers
   * treat "no picks" as "skip", never as a validation error.
   */
  multiselect: (message: string, options: SelectOption[]) => Promise<string[]>
  text: (
    message: string,
    options?: { placeholder?: string; defaultValue?: string },
  ) => Promise<string>
  /** Like text, but input is masked — the value never echoes to the terminal or scrollback. */
  password: (message: string) => Promise<string>
  confirm: (message: string, initialValue: boolean) => Promise<boolean>
  spinner: () => Spinner
}

// 130 = 128 + SIGINT, the shell convention for ctrl-C.
const exitOnCancel = <T>(value: T | typeof clack.CANCEL_SYMBOL): T => {
  if (clack.isCancel(value)) {
    clack.cancel("Cancelled.")
    process.exit(130)
  }
  return value
}

/**
 * The production Prompts implementation: a thin pass-through to
 * @clack/prompts, plus two behaviors the Prompts type promises its callers —
 * every interactive prompt exits the process on ctrl-C (via exitOnCancel),
 * so flow code never sees a cancel symbol and answers are always plain
 * values; and select/text/confirm adapt clack's options-object signatures to
 * the flatter Prompts signatures that the commands and the test stub share.
 */
export const createPrompts = (): Prompts => ({
  inputIsTerminal: () => process.stdin.isTTY === true,
  intro: (message) => clack.intro(message),
  outro: (message) => clack.outro(message),
  // Leading + trailing newline sets the block off from the surrounding clack
  // output without a box around it.
  print: (message) => process.stdout.write(`\n${message}\n`),
  log: (message) => clack.log.info(message),
  success: (message) => clack.log.success(message),
  warn: (message) => clack.log.warn(message),
  error: (message) => clack.log.error(message),
  // clack types an option by a conditional type a generic value cannot pass,
  // so its answer is matched back to the option that carries the typed value.
  select: async (message, options, initialValue) => {
    const choices: SelectOption[] = options
    const answer = exitOnCancel(await clack.select({ message, options: choices, initialValue }))
    const pickedOption = options.find((option) => option.value === answer)

    if (!pickedOption) throw new Error(`select returned a value that is not an option: ${answer}`)
    return pickedOption.value
  },
  // required: false makes an empty submission legal — the Prompts contract
  // promises "no picks" resolves to [] instead of a re-prompt loop.
  multiselect: async (message, options) =>
    exitOnCancel(await clack.multiselect({ message, options, required: false })),
  text: async (message, options = {}) =>
    exitOnCancel(
      await clack.text({
        message,
        placeholder: options.placeholder,
        defaultValue: options.defaultValue,
      }),
    ),
  password: async (message) => exitOnCancel(await clack.password({ message })),
  confirm: async (message, initialValue) =>
    exitOnCancel(await clack.confirm({ message, initialValue })),
  spinner: () => {
    const clackSpinner = clack.spinner()
    return {
      start: (message) => clackSpinner.start(message),
      stop: (message) => clackSpinner.stop(message),
    }
  },
})

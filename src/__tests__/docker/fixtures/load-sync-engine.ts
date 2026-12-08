/**
 * Loads the Sync engine class from the image's own obsidian-headless bundle.
 *
 * The bundle has no exports, so it is compiled with its closing CLI call
 * (`x.parse();`) replaced by an export of the engine class (`is`). Both names
 * are minified identifiers of obsidian-headless 0.0.14 — CONTRIBUTING.md →
 * "Upgrading obsidian-headless" lists them for re-checking on a bump.
 *
 * The bundle resolves its config root from HOME and XDG_CONFIG_HOME once, as
 * it loads, so a caller sets both before this call.
 */
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname } from "node:path"

/** The bundle's closing CLI call, which starts the command-line parser. */
const BUNDLE_ENTRY_CALL = /x\.parse\(\);\s*$/

/** A shebang line at the top of the bundle, which `new Function` rejects. */
const SHEBANG_LINE = /^#!.*\n/

type SyncEngineConstructor<SyncEngine> = new (options: unknown) => SyncEngine

const isSyncEngineConstructor = <SyncEngine>(
  value: unknown,
): value is SyncEngineConstructor<SyncEngine> => {
  return typeof value === "function"
}

/** `SyncEngine` is the caller's type for the engine members it uses. */
export const loadSyncEngine = <SyncEngine>(cliPath: string): SyncEngineConstructor<SyncEngine> => {
  const bundleSource = readFileSync(cliPath, "utf8").replace(SHEBANG_LINE, "")
  // `is` is the engine class's minified name in the bundle.
  const exportingSource = bundleSource.replace(BUNDLE_ENTRY_CALL, "module.exports={Engine:is};")

  if (exportingSource === bundleSource) {
    throw new Error(`no closing x.parse() call in ${cliPath}`)
  }

  const bundleModule: { exports: { Engine?: unknown } } = { exports: {} }
  // Simulates a CJS module scope (require, module, exports, __filename,
  // __dirname). The source is the pinned vendor bundle, never user input.
  const compileBundle = new Function(
    "require",
    "module",
    "exports",
    "__filename",
    "__dirname",
    exportingSource,
  )
  compileBundle(
    createRequire(cliPath),
    bundleModule,
    bundleModule.exports,
    cliPath,
    dirname(cliPath),
  )

  const { Engine } = bundleModule.exports

  if (!isSyncEngineConstructor<SyncEngine>(Engine)) {
    throw new Error(`the bundle's engine class (is) is missing from ${cliPath}`)
  }
  return Engine
}

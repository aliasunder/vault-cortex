import { fileURLToPath } from "node:url"
import { build } from "esbuild"

const AUTHORIZER_ENTRY_POINT = fileURLToPath(
  new URL("../src/lambda-functions/authorizer.ts", import.meta.url),
)

/** Bundles the Lambda authorizer and everything it imports into one ES module. */
export const bundleAuthorizer = async (): Promise<string> => {
  const { outputFiles } = await build({
    entryPoints: [AUTHORIZER_ENTRY_POINT],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    // The authorizer's runtime in index.ts.
    target: "node24",
    // Prefers a package's ES module build, which esbuild can drop unused code
    // from, over the CommonJS one that platform: "node" puts first.
    mainFields: ["module", "main"],
    // CommonJS dependencies call require, which an ES module does not have.
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
  })
  const [bundle] = outputFiles

  if (!bundle) throw new Error("esbuild wrote no bundle for the authorizer")
  return bundle.text
}

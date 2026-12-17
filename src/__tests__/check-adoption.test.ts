import { spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { describe, expect, it, onTestFinished } from "vitest"

/**
 * Behavioral spec for the test deploy's preview check
 * (.github/scripts/check-adoption.sh with adoption-changes.jq): which previews
 * it lets through to `pulumi up`, and what it prints for one it stops. The real
 * script runs under `bash` with the real `jq`; an `npm` stand-in first on PATH
 * prints the preview each test writes.
 */

const SCRIPT_PATH = resolve(import.meta.dirname, "../../.github/scripts/check-adoption.sh")

// The jq filter is the code under test, so these tests skip on a machine
// without jq rather than stand one in. CI's runners have jq.
const jqInstalled = spawnSync("jq", ["--version"]).status === 0

const ROLE = "VaultCortexApiAuthorizerBearerauthHandlerRole"
const FUNCTION = "VaultCortexApiAuthorizerBearerauthHandlerFunction"
const CODE_OBJECT_TYPE =
  "sst:aws:ApiGatewayV2Authorizer$sst:aws:Function$aws:s3/bucketObjectv2:BucketObjectv2"

/** The function properties that the rehearsal's preview of the adoption changed. */
const ADOPTED_FUNCTION_PROPERTIES = [
  "code",
  "environment.variables.SST_KEY",
  "environment.variables.SST_KEY_FILE",
  "environment.variables.SST_RESOURCE_App",
  "lastModified",
  "loggingConfig",
  "s3Bucket",
  "s3Key",
]

const LAMBDA_TRUST_STATEMENT = {
  Action: "sts:AssumeRole",
  Effect: "Allow",
  Principal: { Service: "lambda.amazonaws.com" },
  Sid: "AllowAssumeRole",
}

type PreviewStep = {
  op: string
  urn: string
  detailedDiff?: Record<string, { kind: string }>
  newState?: { inputs: { assumeRolePolicy: string } }
}

type Preview = { changeSummary: Record<string, number>; steps: ReadonlyArray<PreviewStep> }

const urnFor = (type: string, name: string): string => {
  return `urn:pulumi:test::vault-cortex::${type}::${name}`
}

const diffOf = (properties: ReadonlyArray<string>): Record<string, { kind: string }> => {
  return Object.fromEntries(properties.map((property) => [property, { kind: "update" }]))
}

type TrustStatement = Readonly<Record<string, unknown>>

const roleUpdate = (...statements: ReadonlyArray<TrustStatement>): PreviewStep => {
  const assumeRolePolicy = JSON.stringify({ Statement: statements, Version: "2012-10-17" })
  return {
    op: "update",
    urn: urnFor("aws:iam/role:Role", ROLE),
    detailedDiff: diffOf(["assumeRolePolicy"]),
    newState: { inputs: { assumeRolePolicy } },
  }
}

/** A preview of the adoption itself: the role and the function updated, SST's
 *  objects deleted, and the rest of the stack unchanged. */
const ADOPTION_PREVIEW: Preview = {
  changeSummary: { delete: 4, same: 33, update: 2 },
  steps: [
    { op: "same", urn: urnFor("aws:lightsail/instance:Instance", "VaultCortexVm") },
    roleUpdate(LAMBDA_TRUST_STATEMENT),
    {
      op: "update",
      urn: urnFor("aws:lambda/function:Function", FUNCTION),
      detailedDiff: diffOf(ADOPTED_FUNCTION_PROPERTIES),
    },
    {
      op: "delete",
      urn: urnFor(CODE_OBJECT_TYPE, "VaultCortexApiAuthorizerBearerauthHandlerCode"),
    },
    {
      op: "delete",
      urn: urnFor(CODE_OBJECT_TYPE, "VaultCortexApiAuthorizerBearerauthHandlerSourcemap0"),
    },
    { op: "delete", urn: urnFor("random:index/randomBytes:RandomBytes", "LambdaEncryptionKey") },
    { op: "delete", urn: urnFor("sst:sst:Secret", "McpAuthToken") },
  ],
}

/** The adoption preview with the step for one resource replaced. */
const withStepChanged = (name: string, change: (step: PreviewStep) => PreviewStep): Preview => {
  const steps = ADOPTION_PREVIEW.steps.map((step) => {
    return step.urn.endsWith(`::${name}`) ? change(step) : step
  })
  return { ...ADOPTION_PREVIEW, steps }
}

const withStepAdded = (step: PreviewStep): Preview => {
  return { ...ADOPTION_PREVIEW, steps: [...ADOPTION_PREVIEW.steps, step] }
}

const withTrust = (...statements: ReadonlyArray<TrustStatement>): Preview => {
  return withStepChanged(ROLE, () => roleUpdate(...statements))
}

const runnerPath = (): string => {
  const path = process.env.PATH

  if (!path) throw new Error("the preview check tests need a PATH")
  return path
}

type CheckRun = { status: number | null; stdout: string; stderr: string }

/** What the `npm` stand-in does: print a preview, or fail with some output. */
type StandIn = { preview: string } | { failsWith: { stdout: string; stderr: string } }

/** The stand-in's lines after the one that saves its arguments. */
const standInOutput = (standIn: StandIn, previewFile: string): string => {
  if ("preview" in standIn) return `cat "${previewFile}"`
  return `printf '%s' "$STUB_STDOUT"\nprintf '%s' "$STUB_STDERR" >&2\nexit 1`
}

/** Runs the check, and returns its result and the arguments npm was given. */
const runCheck = (standIn: StandIn): { run: CheckRun; npmArgs: string } => {
  // realpath: macOS's tmpdir is a symlink.
  const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "check-adoption-")))
  onTestFinished(() => rmSync(tempDir, { recursive: true, force: true }))
  const binDir = join(tempDir, "bin")
  const argsFile = join(tempDir, "npm-args")
  const previewFile = join(tempDir, "preview.json")
  mkdirSync(binDir)
  writeFileSync(previewFile, "preview" in standIn ? standIn.preview : "")

  // PATH lookup skips a file without the executable bit.
  const npmStandIn = join(binDir, "npm")
  writeFileSync(
    npmStandIn,
    `#!/bin/sh\nprintf '%s' "$*" > "${argsFile}"\n${standInOutput(standIn, previewFile)}\n`,
  )
  chmodSync(npmStandIn, 0o755)

  const failure = "failsWith" in standIn ? standIn.failsWith : { stdout: "", stderr: "" }
  const env = {
    PATH: `${binDir}:${runnerPath()}`,
    HOME: tempDir,
    STUB_STDOUT: failure.stdout,
    STUB_STDERR: failure.stderr,
  }
  const result = spawnSync("bash", [SCRIPT_PATH], { cwd: tempDir, env, encoding: "utf8" })
  return {
    run: { status: result.status, stdout: result.stdout, stderr: result.stderr },
    npmArgs: readFileSync(argsFile, "utf8"),
  }
}

const checkPreview = (preview: Preview): CheckRun => {
  return runCheck({ preview: JSON.stringify(preview) }).run
}

const PASSED: CheckRun = {
  status: 0,
  stdout: "The preview holds only the adoption's changes.\n",
  stderr: "",
}

const refusedWith = (...refusedChanges: ReadonlyArray<string>): CheckRun => {
  const header = "The preview holds a change the adoption does not make. Nothing was deployed."
  return { status: 1, stdout: [header, ...refusedChanges, ""].join("\n"), stderr: "" }
}

describe.skipIf(!jqInstalled)("check-adoption.sh", () => {
  it("runs the preview through npm with JSON output and no prompts", () => {
    const { npmArgs } = runCheck({ preview: JSON.stringify(ADOPTION_PREVIEW) })

    expect(npmArgs).toBe("run --silent pulumi -- preview --json --non-interactive")
  })

  it("passes the adoption itself", () => {
    expect(checkPreview(ADOPTION_PREVIEW)).toEqual(PASSED)
  })

  it("passes a preview with nothing left to change, so a rerun works", () => {
    expect(checkPreview({ changeSummary: { same: 33 }, steps: [] })).toEqual(PASSED)
  })

  it("passes a trust policy that lists its one action", () => {
    const preview = withTrust({ ...LAMBDA_TRUST_STATEMENT, Action: ["sts:AssumeRole"] })

    expect(checkPreview(preview)).toEqual(PASSED)
  })

  it("stops a preview that covered no existing resource", () => {
    const preview = { changeSummary: {}, steps: [] }

    expect(checkPreview(preview)).toEqual(refusedWith("the preview covers no existing resource"))
  })

  it("stops a preview that printed nothing", () => {
    expect(runCheck({ preview: "" }).run).toEqual(refusedWith())
  })

  it("stops an operation the steps leave out, and names every planned operation", () => {
    const changeSummary = { ...ADOPTION_PREVIEW.changeSummary, create: 1 }

    expect(checkPreview({ ...ADOPTION_PREVIEW, changeSummary })).toEqual(
      refusedWith("it plans: create, delete, same, update"),
    )
  })

  it.each([
    {
      label: "lets any principal assume the role",
      statement: { ...LAMBDA_TRUST_STATEMENT, Principal: "*" },
    },
    { label: "denies", statement: { ...LAMBDA_TRUST_STATEMENT, Effect: "Deny" } },
    {
      label: "grants another action",
      statement: { ...LAMBDA_TRUST_STATEMENT, Action: "sts:TagSession" },
    },
  ])(
    "stops a trust policy that $label, naming the property and never its value",
    ({ statement }) => {
      expect(checkPreview(withTrust(statement))).toEqual(
        refusedWith(`update aws:iam/role:Role ${ROLE} assumeRolePolicy`),
      )
    },
  )

  it("stops a trust policy whose second statement lets any principal assume the role", () => {
    const preview = withTrust(LAMBDA_TRUST_STATEMENT, { ...LAMBDA_TRUST_STATEMENT, Principal: "*" })

    expect(checkPreview(preview)).toEqual(
      refusedWith(`update aws:iam/role:Role ${ROLE} assumeRolePolicy`),
    )
  })

  it("stops a function update that changes a property outside the adoption's list", () => {
    const changedProperties = [...ADOPTED_FUNCTION_PROPERTIES, "memorySize"]
    const preview = withStepChanged(FUNCTION, (step) => ({
      ...step,
      detailedDiff: diffOf(changedProperties),
    }))

    expect(checkPreview(preview)).toEqual(
      refusedWith(
        `update aws:lambda/function:Function ${FUNCTION} ${changedProperties.toSorted().join(", ")}`,
      ),
    )
  })

  it("stops an update that names no changed property", () => {
    const preview = withStepChanged(FUNCTION, ({ op, urn }) => ({ op, urn }))

    expect(checkPreview(preview)).toEqual(
      refusedWith(`update aws:lambda/function:Function ${FUNCTION} `),
    )
  })

  it("stops an update of an adopted name on another resource type", () => {
    const preview = withStepChanged(ROLE, (step) => ({
      ...step,
      urn: urnFor("aws:iam/policy:Policy", ROLE),
    }))

    expect(checkPreview(preview)).toEqual(
      refusedWith(`update aws:iam/policy:Policy ${ROLE} assumeRolePolicy`),
    )
  })

  it.each([
    {
      label: "a delete of an object SST did not leave",
      step: { op: "delete", urn: urnFor("aws:s3/bucketObjectv2:BucketObjectv2", "Other") },
      refusal: "delete aws:s3/bucketObjectv2:BucketObjectv2 Other ",
    },
    {
      label: "a replacement of the instance",
      step: { op: "replace", urn: urnFor("aws:lightsail/instance:Instance", "VaultCortexVm") },
      refusal: "replace aws:lightsail/instance:Instance VaultCortexVm ",
    },
    {
      label: "a new resource",
      step: { op: "create", urn: urnFor("aws:lightsail/staticIp:StaticIp", "Second") },
      refusal: "create aws:lightsail/staticIp:StaticIp Second ",
    },
  ])("stops $label", ({ step, refusal }) => {
    expect(checkPreview(withStepAdded(step))).toEqual(refusedWith(refusal))
  })

  it("stops a failed preview without printing its output or errors", () => {
    const failsWith = {
      stdout: '{"partial": "203.0.113.7"}',
      stderr: "error: token test-secret-value",
    }

    expect(runCheck({ failsWith }).run).toEqual({
      status: 1,
      stdout: "The preview failed. Nothing was deployed.\n",
      stderr: "",
    })
  })
})

import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

const probeFolder = mkdtempSync(join(tmpdir(), "letter-case-probe-"))

/** True when the disk holding the temp folder opens a name in any letter case,
 *  as a Mac's does by default. A test that needs two names differing only in
 *  letter case cannot pass there, so mark it
 *  `it.skipIf(tempDiskIgnoresLetterCase)`. CI runs it on a Linux disk. */
export const tempDiskIgnoresLetterCase = existsSync(
  join(tmpdir(), basename(probeFolder).toUpperCase()),
)

rmSync(probeFolder, { recursive: true, force: true })

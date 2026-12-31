import { describe, expect, it, onTestFinished, vi } from "vitest"
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { filterValidSymlinks } from "../filter-valid-symlinks.js"
import { logger } from "../../logger.js"

describe("filterValidSymlinks", () => {
  it("skips a refused link, logs its path and keeps an accepted file link", async () => {
    const root = await mkdtemp(join(tmpdir(), "filter-links-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    await mkdir(join(root, "targets"))
    await writeFile(join(root, "targets", "note.md"), "ordinary")
    await symlink(join(root, "targets/note.md"), join(root, "allowed.md"))
    await symlink(join(root, "targets/note.md"), join(root, "refused.md"))
    const warn = vi.spyOn(logger, "warn")
    onTestFinished(() => warn.mockRestore())
    const entries = await readdir(root, { withFileTypes: true })
    const filtered = await filterValidSymlinks({
      entries,
      normalizedRoot: root,
      logger,
      refusesLink: (path) => path === join(root, "refused.md"),
    })
    expect(filtered.map((entry) => entry.name).toSorted()).toEqual(["allowed.md", "targets"])
    expect(warn).toHaveBeenCalledExactlyOnceWith("symlink target refused, skipping", {
      path: "refused.md",
    })
  })
})

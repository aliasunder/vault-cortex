import { readFile } from "node:fs/promises"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { readMountPoints } from "../read-mount-points.js"

vi.mock("node:fs/promises", { spy: true })

const stubMountInfo = (mountInfo: string): void => {
  vi.mocked(readFile).mockResolvedValue(mountInfo)
  onTestFinished(() => {
    vi.mocked(readFile).mockReset()
  })
}

describe("readMountPoints", () => {
  it("returns the mount point of every line, whatever the number of optional fields", async () => {
    // Lines of a container on Docker 29.1.3, with shortened disk paths.
    stubMountInfo(
      [
        "262 235 0:38 / / rw,relatime - overlay overlay rw,lowerdir=/var/lib/a:/var/lib/b",
        "263 262 0:47 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
        "323 262 254:0 /var/lib/docker/volumes/notes/_data /vault rw,relatime master:1 - ext4 /dev/root rw",
        "324 262 254:0 /srv/a\\040b /data rw,relatime shared:7 master:1 - ext4 /dev/root rw",
        "325 262 254:0 /srv/c /My\\040Vault rw,relatime - ext4 /dev/root rw",
        "",
      ].join("\n"),
    )

    expect(await readMountPoints()).toEqual(["/", "/proc", "/vault", "/data", "/My\\040Vault"])
    expect(readFile).toHaveBeenCalledExactlyOnceWith("/proc/self/mountinfo", "utf8")
  })

  it("throws on a line without a mount point", async () => {
    stubMountInfo("262 235 0:38 /\n")

    await expect(readMountPoints()).rejects.toThrow(
      new Error("/proc/self/mountinfo has a line without a mount point"),
    )
  })
})

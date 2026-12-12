import { describe, expect, it } from "vitest"

import {
  describeUnprintableInstallFolder,
  describeUntrustedInstallFolder,
} from "../install-folder.js"

describe("describeUntrustedInstallFolder", () => {
  const targetDir = "/home/me/vault-cortex"

  it.each([
    {
      label: "the user's own folder",
      folder: { ownerUid: 501, mode: 0o40755, aclAllowsAccess: false },
    },
    { label: "a folder root owns", folder: { ownerUid: 0, mode: 0o40755, aclAllowsAccess: false } },
    {
      label: "a folder only its group can also change",
      folder: { ownerUid: 501, mode: 0o40775, aclAllowsAccess: false },
    },
    { label: "a folder that does not exist yet", folder: undefined },
  ])("accepts $label", ({ folder }) => {
    expect(
      describeUntrustedInstallFolder({ targetDir, folder, trustedOwnerIds: [0, 501] }),
    ).toBeUndefined()
  })

  it("accepts any folder where files have no Unix owner", () => {
    expect(
      describeUntrustedInstallFolder({
        targetDir,
        folder: { ownerUid: 4242, mode: 0o40777, aclAllowsAccess: false },
        trustedOwnerIds: undefined,
      }),
    ).toBeUndefined()
  })

  it("refuses a path that is a file, wherever files have no Unix owner too", () => {
    expect(
      describeUntrustedInstallFolder({
        targetDir: "/home/me/notes.md",
        folder: { ownerUid: 501, mode: 0o100644, aclAllowsAccess: false },
        trustedOwnerIds: undefined,
      }),
    ).toBe("/home/me/notes.md is a file, not a folder. Choose a folder with --dir.")
  })

  it("refuses a folder another user owns", () => {
    expect(
      describeUntrustedInstallFolder({
        targetDir,
        folder: { ownerUid: 4242, mode: 0o40755, aclAllowsAccess: false },
        trustedOwnerIds: [0, 501],
      }),
    ).toBe(
      "/home/me/vault-cortex belongs to another user, and the CLI uses only an install folder that you or root own. Choose a folder of your own with --dir.",
    )
  })

  it("refuses a folder whose access list lets other users in", () => {
    expect(
      describeUntrustedInstallFolder({
        targetDir,
        folder: { ownerUid: 501, mode: 0o40755, aclAllowsAccess: true },
        trustedOwnerIds: [0, 501],
      }),
    ).toBe(
      "/home/me/vault-cortex or its .env has access-list entries that let other users in, so the CLI won't use it. Remove them from the folder and its .env with chmod -h -N, or choose another folder with --dir.",
    )
  })

  it("refuses a folder every user can change", () => {
    expect(
      describeUntrustedInstallFolder({
        targetDir,
        folder: { ownerUid: 501, mode: 0o40777, aclAllowsAccess: false },
        trustedOwnerIds: [0, 501],
      }),
    ).toBe(
      "Every user on this machine can change /home/me/vault-cortex, so the CLI won't use it. Remove other users' write permission from it, or choose another folder with --dir.",
    )
  })
})

describe("describeUnprintableInstallFolder", () => {
  it.each([
    { label: "a carriage return", targetDir: "/home/me/notes\r" },
    { label: "an escape", targetDir: "/home/me/notes\u001b[8m" },
    { label: "a tab", targetDir: "/home/me/no\ttes" },
  ])("refuses a path holding $label", ({ targetDir }) => {
    expect(describeUnprintableInstallFolder(targetDir)).toBe(
      "The install folder's path contains a control character, which a terminal cannot show. Choose another folder with --dir.",
    )
  })

  it("accepts a path with spaces, accents and punctuation", () => {
    expect(describeUnprintableInstallFolder("/home/me/Sam's Notes (é) $1/vault-cortex")).toBe(
      undefined,
    )
  })
})

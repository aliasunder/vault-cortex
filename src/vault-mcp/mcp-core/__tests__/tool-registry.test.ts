import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { z } from "zod"
import { TOOL_NAMES, TOOL_REGISTRY, TOOL_REGISTRY_BY_NAME } from "../tool-registry.js"
import type { RegistryEntry } from "../tool-registry.js"

const wikiConfigSchema = z.object({
  pages: z.array(z.object({ title: z.string(), purpose: z.string() })),
})

/** Matches every tool name in a text, such as `vault_read_note`. */
const TOOL_NAME_RE = /\bvault_[a-z_]+/g

describe("TOOL_REGISTRY", () => {
  it("registry names are unique", () => {
    const names = TOOL_REGISTRY.map((entry) => entry.name)
    expect(new Set(names).size).toBe(names.length)
  })

  it("registry entries and TOOL_NAMES values are the same set", () => {
    const registryNames = TOOL_REGISTRY.map((entry) => entry.name).toSorted()
    const nameConstants = Object.values(TOOL_NAMES).toSorted()
    expect(registryNames).toEqual(nameConstants)
  })

  // The generated wiki tends to leave out a tool that its config does not name.
  it("the wiki config's Tool Reference page names exactly the registered tools", () => {
    const wikiConfigUrl = new URL("../../../../.devin/wiki.json", import.meta.url)
    const wikiConfig = wikiConfigSchema.parse(JSON.parse(readFileSync(wikiConfigUrl, "utf8")))
    const toolReferencePage = wikiConfig.pages.find((page) => page.title === "Tool Reference")

    const toolNamesInPage = toolReferencePage?.purpose.match(TOOL_NAME_RE)
    expect(toolNamesInPage?.toSorted()).toEqual(Object.values(TOOL_NAMES).toSorted())
  })

  it("the by-name lookup covers every registry entry", () => {
    for (const entry of TOOL_REGISTRY) {
      expect(TOOL_REGISTRY_BY_NAME.get(entry.name)).toBe(entry)
    }
  })

  // Written out, so a wrong mark cannot pass tests that read it from the
  // registry. Every other write tool changes something that exists.
  it("exactly the three tools that create change what exists only with overwrite", () => {
    const createTools = TOOL_REGISTRY.filter((entry) => {
      return entry.changesExisting === "only-with-overwrite"
    }).map((entry) => entry.name)

    expect(createTools.toSorted()).toEqual([
      "vault_get_upload_link",
      "vault_write_file",
      "vault_write_note",
    ])
  })

  it("does not compile a write entry without changesExisting, or a read entry with it", () => {
    const hints = { destructiveHint: false, idempotentHint: true, openWorldHint: false }
    const writeAnnotations = { ...hints, readOnlyHint: false } as const
    const readAnnotations = { ...hints, readOnlyHint: true } as const

    // The build typechecks this file, and an unused @ts-expect-error fails it.
    // @ts-expect-error -- a write tool has to say when it changes what exists
    const unmarkedWriteEntry: RegistryEntry = {
      name: "vault_patch_note",
      group: "vault-crud",
      annotations: writeAnnotations,
    }
    // @ts-expect-error -- a read tool changes nothing, so it has no such field
    const markedReadEntry: RegistryEntry = {
      name: "vault_read_note",
      group: "vault-crud",
      changesExisting: "always",
      annotations: readAnnotations,
    }

    expect([unmarkedWriteEntry.name, markedReadEntry.name]).toEqual([
      "vault_patch_note",
      "vault_read_note",
    ])
  })

  // Literal spot-checks so a registry typo cannot self-certify through
  // tests that derive their expectations from the registry itself.
  it("vault_read_note is a read-only vault-crud tool", () => {
    expect(TOOL_REGISTRY_BY_NAME.get("vault_read_note")).toEqual({
      name: "vault_read_note",
      group: "vault-crud",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    })
  })

  it("vault_write_note is a destructive write", () => {
    expect(TOOL_REGISTRY_BY_NAME.get("vault_write_note")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    })
  })

  it("vault_update_memory is an additive, replay-safe write", () => {
    expect(TOOL_REGISTRY_BY_NAME.get("vault_update_memory")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    })
  })

  it("vault_update_properties is a destructive but idempotent write", () => {
    expect(TOOL_REGISTRY_BY_NAME.get("vault_update_properties")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    })
  })

  it("vault_insert_at_anchor is an additive, non-idempotent write", () => {
    expect(TOOL_REGISTRY_BY_NAME.get("vault_insert_at_anchor")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    })
  })

  it("vault_replace_span is a destructive, non-idempotent write", () => {
    expect(TOOL_REGISTRY_BY_NAME.get("vault_replace_span")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    })
  })

  it("vault_update_task is a destructive, non-idempotent write", () => {
    expect(TOOL_REGISTRY_BY_NAME.get("vault_update_task")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    })
  })

  it("vault_write_file is a destructive, non-idempotent write", () => {
    expect(TOOL_REGISTRY_BY_NAME.get("vault_write_file")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    })
  })

  it("vault_delete_file is a destructive, non-idempotent write", () => {
    expect(TOOL_REGISTRY_BY_NAME.get("vault_delete_file")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    })
  })

  it("vault_get_upload_link is a destructive, non-idempotent write", () => {
    expect(TOOL_REGISTRY_BY_NAME.get("vault_get_upload_link")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    })
  })

  it("vault_move_file is a destructive, non-idempotent write", () => {
    expect(TOOL_REGISTRY_BY_NAME.get("vault_move_file")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    })
  })

  it("the flag-gated groups contain exactly the memory and asset tools", () => {
    const memoryTools = TOOL_REGISTRY.filter((entry) => entry.group === "memory").map(
      (entry) => entry.name,
    )
    const assetTools = TOOL_REGISTRY.filter((entry) => entry.group === "asset").map(
      (entry) => entry.name,
    )
    expect(memoryTools.toSorted()).toEqual([
      "vault_delete_memory",
      "vault_get_memory",
      "vault_list_memory_files",
      "vault_memory_recall",
      "vault_update_memory",
    ])
    expect(assetTools.toSorted()).toEqual([
      "vault_delete_file",
      "vault_get_upload_link",
      "vault_list_files",
      "vault_move_file",
      "vault_read_file",
      "vault_write_file",
    ])
  })
})

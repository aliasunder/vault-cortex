/** Seeds states Git or a host filesystem may normalize before Docker sees them. */

import { dockerOrThrow, ensureRunVolume, runLabelArgs } from "../../docker/docker-harness.js"

type SampleEntry = {
  path: string
  bytes: Buffer
  mode: number
  linkTarget?: string
  modifiedTime: number
  type: "file" | "directory" | "link"
}

const textPdf = (): Buffer => {
  const content = "BT /F1 12 Tf 72 720 Td (quartzfalcon) Tj ET\n"
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`,
  ]
  // Each offset points to the object's first byte, including the PDF header.
  let document = "%PDF-1.4\n"
  const offsets: number[] = []

  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(document))
    document += `${index + 1} 0 obj\n${object}\nendobj\n`
  }

  const xrefOffset = Buffer.byteLength(document)
  const xrefEntries = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
  document += `xref\n0 6\n0000000000 65535 f \n${xrefEntries.join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(document)
}

type SampleInput = {
  path: string
  content?: string | Buffer
  type?: SampleEntry["type"]
  mode?: number
  linkTarget?: string
}

const sampleInputs: ReadonlyArray<SampleInput> = [
  { path: ".", type: "directory" },
  { path: ".obsidian", type: "directory" },
  // app.json is empty so Obsidian uses system trash; only those deletes enter the later sweep.
  { path: ".obsidian/app.json", content: "{}\n" },
  { path: ".trash", type: "directory" },
  { path: ".trash/user-kept.md", content: "A discarded sketch kept by its author.\n" },
  { path: "About Me", type: "directory" },
  // One template name holds user text; the other four template names are deliberately missing.
  { path: "About Me/Me.md", content: "My own memory text must survive.\n" },
  { path: "Notes", type: "directory" },
  {
    path: "Notes/known.md",
    content:
      "# Orchard\n\nHoneybees transfer pollen between apple blossoms, so the orchard bears fruit.\n\n%% vextrolim %%\n",
  },
  { path: "delete-me.md", content: "A note deleted by the released server.\n" },
  { path: "windows.md", content: "# Windows\r\n\r\nKeep these line endings.\r\n" },
  { path: "bom.md", content: "\ufeff# Keep the byte order mark\n" },
  { path: "no-final-newline.md", content: "Keep the ending" },
  {
    path: "broken-properties.md",
    content: "---\ntags: [unfinished\n---\nKeep the broken properties.\n",
  },
  { path: "empty.md", content: "" },
  {
    path: "tasks.md",
    content: "- [ ] Tend the garden 📅 2020-01-02\n- [x] Plant a tree [completion:: 2020-01-01]\n",
  },
  {
    path: "board.md",
    content: "---\nkanban-plugin: board\n---\n\n## Active\n\n- [ ] Draw the pond\n\n## Done\n",
  },
  { path: "Daily", type: "directory" },
  { path: "Daily/2020-01-01.md", content: "# A quiet day\n\nWalked to the pond.\n" },
  { path: "日本語.md", content: "# 庭\n" },
  { path: "cafe\u0301.md", content: "Keep the decomposed name.\n" },
  { path: "no\u00a0break.md", content: "Keep the no-break space.\n" },
  { path: "Case.md", content: "Upper-case name.\n" },
  { path: "case.md", content: "Lower-case name.\n" },
  { path: "read-only.md", content: "Keep this read-only.\n", mode: 0o444 },
  { path: "empty-folder", type: "directory" },
  { path: "linked.md", type: "link", linkTarget: "windows.md" },
  { path: "reading.pdf", content: textPdf() },
  {
    path: "pixel.png",
    content: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1cAAAAASUVORK5CYII=",
      "base64",
    ),
  },
  {
    path: "drawing.canvas",
    content:
      '{"nodes":[{"id":"garden","type":"text","x":0,"y":0,"width":200,"height":100,"text":"A pond sketch"}],"edges":[]}\n',
  },
  { path: "plain.txt", content: "A plain garden inventory.\n" },
]

const sampleEntries: ReadonlyArray<SampleEntry> = sampleInputs.map((entry, index) => {
  const type = entry.type ?? "file"
  return {
    path: entry.path,
    bytes: Buffer.from(entry.content ?? ""),
    mode: entry.mode ?? (type === "directory" ? 0o755 : 0o644),
    // Distinct old times expose rewrites without depending on the host's clock.
    modifiedTime: 1_577_836_800 + index,
    type,
    ...(entry.linkTarget ? { linkTarget: entry.linkTarget } : {}),
  }
})

export const SAMPLE_PATHS: ReadonlyArray<string> = sampleEntries
  .map((entry) => entry.path)
  .toSorted()

const SEED_SCRIPT = `
  const fs = require("node:fs")
  const entries = JSON.parse(process.argv[1])
  for (const entry of entries) {
    const path = "/vault/" + entry.path
    if (entry.type === "directory") fs.mkdirSync(path, { recursive: true })
    if (entry.type === "file") fs.writeFileSync(path, Buffer.from(entry.bytes, "base64"))
    if (entry.type === "link") fs.symlinkSync(entry.linkTarget, path)
    fs.lchownSync(path, 1000, 1000)
    if (entry.type !== "link") fs.chmodSync(path, entry.mode)
  }
  const deepestFirst = entries.toSorted((a, b) => b.path.split("/").length - a.path.split("/").length)
  const files = deepestFirst.filter((entry) => entry.type !== "directory")
  const folders = deepestFirst.filter((entry) => entry.type === "directory" && entry.path !== ".")
  const root = entries.filter((entry) => entry.path === ".")
  for (const entry of [...files, ...folders, ...root]) {
    fs.lutimesSync("/vault/" + entry.path, entry.modifiedTime, entry.modifiedTime)
  }
`

export const seedSampleVault = async ({
  image,
  volume,
  name,
}: {
  image: string
  volume: string
  name: string
}): Promise<void> => {
  await ensureRunVolume(volume)
  const entries = sampleEntries.map((entry) => ({
    ...entry,
    bytes: entry.bytes.toString("base64"),
  }))
  await dockerOrThrow([
    "run",
    "--rm",
    "--pull=never",
    "--name",
    name,
    ...runLabelArgs(),
    "--user",
    "0",
    "--entrypoint",
    "node",
    "-v",
    `${volume}:/vault`,
    image,
    "-e",
    SEED_SCRIPT,
    JSON.stringify(entries),
  ])
}

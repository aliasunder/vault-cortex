import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

/** Writes `config` as the Tasks plugin's data.json, creating the plugin's
 *  folder in the vault when it is missing. */
export const writeTasksPluginConfig = async (
  vaultPath: string,
  config: Record<string, unknown>,
): Promise<void> => {
  const pluginDir = join(vaultPath, ".obsidian", "plugins", "obsidian-tasks-plugin")
  await mkdir(pluginDir, { recursive: true })
  await writeFile(join(pluginDir, "data.json"), JSON.stringify(config), "utf8")
}

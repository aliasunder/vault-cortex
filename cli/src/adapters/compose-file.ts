import { existsSync } from "node:fs"
import { join } from "node:path"

/** The file names `docker compose` looks for in a folder. */
const COMPOSE_FILE_NAMES = [
  "compose.yaml",
  "compose.yml",
  "docker-compose.yaml",
  "docker-compose.yml",
]

/** Whether `folder` holds a Compose file; false when it can't be read. */
export const folderHoldsComposeFile = (folder: string): boolean => {
  return COMPOSE_FILE_NAMES.some((fileName) => existsSync(join(folder, fileName)))
}

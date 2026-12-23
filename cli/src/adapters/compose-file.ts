import { existsSync } from "node:fs"
import { join } from "node:path"

/** The file names `docker compose` looks for in a folder, in the order it tries them. */
const COMPOSE_FILE_NAMES = [
  "compose.yaml",
  "compose.yml",
  "docker-compose.yaml",
  "docker-compose.yml",
]

/** The first Compose file in `folder`, or undefined when it holds none or can't be read. */
export const findComposeFile = (folder: string): string | undefined => {
  return COMPOSE_FILE_NAMES.find((fileName) => existsSync(join(folder, fileName)))
}

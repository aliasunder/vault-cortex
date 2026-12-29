import { dirname } from "node:path"

/** An empty database setting uses the container's data volume. */
export const resolveDataFolder = (indexDbPathSetting: string | undefined): string => {
  return indexDbPathSetting ? dirname(indexDbPathSetting) : "/data"
}

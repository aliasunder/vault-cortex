/** Which images are Vault Cortex's, so a command can tell its own containers from another app's. */

/** The image on GHCR and on its Docker Hub mirror, which Docker also reports without docker.io/. */
const VAULT_CORTEX_IMAGE_REPOSITORIES = [
  "ghcr.io/aliasunder/vault-cortex",
  "aliasunder/vault-cortex",
  "docker.io/aliasunder/vault-cortex",
]

/** True for any tag or digest of the Vault Cortex image. */
export const isVaultCortexImage = (image: string): boolean => {
  return VAULT_CORTEX_IMAGE_REPOSITORIES.some((repository) => {
    return (
      image === repository ||
      image.startsWith(`${repository}:`) ||
      image.startsWith(`${repository}@`)
    )
  })
}

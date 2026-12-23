import { instanceVolumeMounts, type DockerRunner } from "../adapters/docker.js"
import { envFile } from "../adapters/env-file.js"
import type { Prompts } from "../adapters/prompts.js"
import { applyPickedSettings } from "../rules/env-edits.js"
import {
  buildSettingsSavedWithoutRuntimeMessage,
  describeComposeFileConfigureRefusal,
  describeComposeInstallRefusal,
  describeOtherStorageRefusal,
  vaultCortexCommand,
} from "../rules/messages.js"
import { containerStart } from "../steps/container-start.js"
import {
  requireInitializedDir,
  resolveDeployment,
  type InitializedDir,
} from "../steps/deployment.js"
import { resolveInstallManager } from "../steps/install-manager.js"
import { askOptionalSettings } from "../steps/optional-settings.js"
import { readPortsOfOtherContainers } from "../steps/port-prompt.js"

export type ConfigureFlags = {
  dir?: string
}

export type ConfigureDeps = {
  prompts: Prompts
  docker: DockerRunner
  fetchFn: typeof fetch
}

/**
 * Whether configure may save to the install's .env, or undefined after
 * reporting why not:
 * - on any sign that Compose runs the install it refuses, because configure
 *   accepts values Compose reads differently, such as a folder named "Work #1";
 * - a container on other storage would lose its data at the restart that
 *   applies the settings;
 * - with Docker unavailable and no Compose file in the folder it saves, and
 *   `dockerAnswers` is false.
 */
const checkSaveAllowed = (
  initialized: InitializedDir,
  deps: { prompts: Prompts; docker: DockerRunner },
): { dockerAnswers: boolean } | undefined => {
  const { prompts } = deps
  const { targetDir, mode, instanceName } = initialized
  const manager = resolveInstallManager({ install: initialized, done: "nothing" }, deps)

  if (!manager) return undefined

  switch (manager.kind) {
    case "cli":
      return { dockerAnswers: true }
    case "docker-unavailable": {
      if (!manager.folderHoldsComposeFile) return { dockerAnswers: false }
      const { daemonStatus } = manager
      prompts.error(describeComposeFileConfigureRefusal({ mode, targetDir, daemonStatus }))
      return undefined
    }
    case "compose":
      prompts.error(
        manager.evidence === "container"
          ? describeComposeInstallRefusal({
              command: "configure",
              mode,
              targetDir,
              composeFolder: manager.container?.installFolder?.path,
              done: "nothing",
            })
          : describeComposeFileConfigureRefusal({ mode, targetDir, daemonStatus: undefined }),
      )
      return undefined
    case "other-storage":
      prompts.error(
        describeOtherStorageRefusal({
          command: "configure",
          instanceName,
          mode,
          targetDir,
          installVolumes: instanceVolumeMounts(initialized),
          done: "nothing",
        }),
      )
      return undefined
  }
}

/**
 * Interactively changes optional settings in an existing deployment's .env,
 * then offers to re-create the container so the new values take effect (the
 * env-file is only read at container creation). A stopped daemon or a declined
 * restart still exits 0 with the settings saved and a restart hint printed. An
 * accepted restart that fails exits 1, with the settings still saved. An
 * install the CLI does not run is refused before the first question.
 */
export const runConfigure = async (flags: ConfigureFlags, deps: ConfigureDeps): Promise<number> => {
  const { prompts, docker, fetchFn } = deps

  prompts.intro("vault-cortex configure")

  // Editing settings only needs an init'd .env — the full start validation
  // (PORT, VAULT_PATH, PUBLIC_URL) runs later, only when a restart is requested.
  const initialized = requireInitializedDir(flags.dir, prompts)

  if (!initialized) return 1
  const { targetDir, envFilePath, envContent, mode, instanceName } = initialized
  const saveCheck = checkSaveAllowed(initialized, deps)

  if (!saveCheck) return 1
  const portsInUse = readPortsOfOtherContainers(
    { instanceName, dockerAnswers: saveCheck.dockerAnswers },
    docker,
  )
  const pickedSettings = await askOptionalSettings({ mode, envContent, portsInUse }, prompts)

  if (Object.keys(pickedSettings).length === 0) {
    // Nothing picked in the chooser and every pick kept both end here. A kept
    // pick has already logged its own "Kept the current value" or "Left unset"
    // line, so this message must not contradict it.
    prompts.log("No changes to apply.")
    prompts.outro("Done.")
    return 0
  }

  // Compose may have started the install while the prompts were open.
  if (!checkSaveAllowed(initialized, deps)) return 1

  // The .env may have been edited while the prompts were open, so it is read
  // again and the new settings apply on top of what it holds now.
  const currentEnvContent = envFile.read(envFilePath) ?? envContent
  const editedEnv = applyPickedSettings({ envContent: currentEnvContent }, pickedSettings)
  envFile.replace(envFilePath, editedEnv.envContent)
  prompts.log(`Updated ${editedEnv.changedNames.join(", ")} in ${targetDir}/.env.`)

  if (editedEnv.publicUrlWarning) prompts.warn(editedEnv.publicUrlWarning)

  const restartCommand = vaultCortexCommand("restart", targetDir)
  const restartHint = `Apply the new settings with: ${restartCommand}`
  // Asked again: Docker may have stopped or started while the prompts were open.
  const restartDaemonStatus = docker.daemonStatus()

  if (restartDaemonStatus !== "running") {
    // Settings are already saved, so every non-running state degrades to the hint.
    prompts.warn(
      buildSettingsSavedWithoutRuntimeMessage({ daemonStatus: restartDaemonStatus, restartHint }),
    )
    prompts.outro("Done.")
    return 0
  }

  const restartNow = await prompts.confirm(
    "Restart the container now to apply the new settings?",
    true,
  )

  if (!restartNow) {
    prompts.log(restartHint)
    prompts.outro("Done.")
    return 0
  }

  // Resolve from disk after the write so the restart honors the new values
  // (a changed PORT must drive the port mapping and health URL).
  const deployment = resolveDeployment(targetDir, prompts)

  if (!deployment) {
    // The edit already succeeded — don't let the failed restart read as a
    // failed configure.
    prompts.warn(
      `The restart did not run — your settings are saved. Fix the issue above, then apply them with: ${restartCommand}`,
    )
    return 1
  }
  return containerStart.recreate(
    {
      deployment,
      command: "restart",
      done: "saved",
      completionWhenRunning: {
        log: "Applied the current .env settings.",
        outro: "Configure complete.",
      },
    },
    { prompts, docker, fetchFn },
  )
}

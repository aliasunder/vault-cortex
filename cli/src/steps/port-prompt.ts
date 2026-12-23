import type { DockerRunner } from "../adapters/docker.js"
import type { Prompts } from "../adapters/prompts.js"
import {
  decidePort,
  isValidPort,
  portInUseMessage,
  portsOfOtherContainers,
  suggestFreePort,
  VALID_PORT_RANGE,
  type PortRequest,
  type PortsInUse,
} from "../rules/ports.js"

/** "ok" carries the .env settings to write for the port; an empty record keeps the default port. */
type PortSettingResult = { kind: "ok"; settings: Record<string, string> } | { kind: "exit" }

/**
 * The ports containers other than the install's own publish. It only shapes
 * what a prompt offers and refuses, so a list Docker can't give counts as no
 * port taken; the start checks the port again.
 */
export const readPortsOfOtherContainers = (
  params: { instanceName: string; dockerAnswers: boolean },
  docker: DockerRunner,
): PortsInUse => {
  const publishedPorts = params.dockerAnswers ? docker.publishedHostPorts() : undefined
  return portsOfOtherContainers(publishedPorts ?? [], params.instanceName)
}

/**
 * Re-prompts until the answer is a valid port no other container on the
 * machine publishes. Without a suggested port, it offers the first free one
 * from 8000 up, and no default when there is none.
 */
export const askFreePort = async (
  params: { suggestedPort?: string; portsInUse: PortsInUse },
  prompts: Prompts,
): Promise<string> => {
  const { suggestedPort, portsInUse } = params
  // A value that isn't a port is never offered, since it would be rejected.
  const offeredPort =
    suggestedPort && isValidPort(suggestedPort) ? suggestedPort : suggestFreePort(portsInUse)
  const answer = (
    await prompts.text("Host port for the server:", {
      defaultValue: offeredPort,
      placeholder: offeredPort,
    })
  ).trim()

  if (!isValidPort(answer)) {
    prompts.error(`PORT must be ${VALID_PORT_RANGE}.`)
    return askFreePort(params, prompts)
  }
  const portUser = portsInUse.get(Number(answer))

  if (!portUser) return answer
  prompts.error(`${portInUseMessage({ port: answer, containerName: portUser })} Pick another port.`)
  // Suggest a free port, so pressing Enter can't pick the taken one again.
  return askFreePort({ portsInUse }, prompts)
}

/**
 * Acts on decidePort's decision for init: a free port is used, a taken one
 * stops a non-interactive run and is asked again otherwise, and an unknown
 * one is asked for.
 */
export const choosePort = async (
  params: { request: PortRequest; portsInUse: PortsInUse; interactive: boolean },
  prompts: Prompts,
): Promise<PortSettingResult> => {
  const { request, portsInUse, interactive } = params
  const decision = decidePort({ request, portsInUse })

  switch (decision.kind) {
    case "use":
      return { kind: "ok", settings: decision.settings }
    case "taken": {
      const message = portInUseMessage(decision)

      if (!interactive) {
        const freePort = suggestFreePort(portsInUse)
        const example = freePort ? `, such as --port ${freePort}` : ""

        prompts.error(`${message} Re-run with a free port${example}.`)
        return { kind: "exit" }
      }
      prompts.warn(message)
      return { kind: "ok", settings: { PORT: await askFreePort({ portsInUse }, prompts) } }
    }
    case "ask":
      return { kind: "ok", settings: { PORT: await askFreePort({ portsInUse }, prompts) } }
  }
}

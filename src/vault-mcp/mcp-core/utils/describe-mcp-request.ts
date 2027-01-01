import { CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server"
import { z } from "zod"

type McpRequestDescription = {
  rpcMethod: string | undefined
  /** The version the client asks for. An `initialize` can be answered with an
   *  older one. */
  protocolVersion: string | undefined
  /** What the client calls itself. Nothing checks it, so only logs and version
   *  history use it. */
  clientName: string | undefined
  clientVersion: string | undefined
}

// Each level falls back by itself, so one malformed field never hides the
// others and no body makes the parse throw.
const optionalText = z.string().optional().catch(undefined)
const clientInfoSchema = z
  .object({ name: optionalText, version: optionalText })
  .optional()
  .catch(undefined)
const mcpRequestSchema = z
  .object({
    method: optionalText,
    params: z
      .object({
        // The 2025 protocol names both once, in initialize.
        protocolVersion: optionalText,
        clientInfo: clientInfoSchema,
        // From 2026-07-28 on, every request names its version here, and most name
        // the client too.
        _meta: z
          .object({
            [PROTOCOL_VERSION_META_KEY]: optionalText,
            [CLIENT_INFO_META_KEY]: clientInfoSchema,
          })
          .optional()
          .catch(undefined),
      })
      .optional()
      .catch(undefined),
  })
  .catch({})

/** What a request says about itself, for the log. It reads any body without
 *  throwing, and leaves out what the body does not hold: a batch, for example,
 *  has no single method. */
export const describeMcpRequest = ({
  body,
  protocolVersionHeader,
}: {
  body: unknown
  protocolVersionHeader: string | undefined
}): McpRequestDescription => {
  const { method, params } = mcpRequestSchema.parse(body)
  const requestMeta = params?._meta
  const clientInfo = requestMeta?.[CLIENT_INFO_META_KEY] ?? params?.clientInfo

  return {
    rpcMethod: method,
    // After initialize, a 2025 client names its version only in the header.
    protocolVersion:
      requestMeta?.[PROTOCOL_VERSION_META_KEY] ?? params?.protocolVersion ?? protocolVersionHeader,
    clientName: clientInfo?.name,
    clientVersion: clientInfo?.version,
  }
}

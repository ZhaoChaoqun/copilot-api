import consola from "consola"

import {
  copilotBaseUrl,
  copilotModelsHeaders,
} from "@copilot-api/runtime/providers/api-config"

import { HTTPError } from "~/lib/http/error"
import { state, type State } from "@copilot-api/runtime/state"
import type { ModelsResponse } from "@copilot-api/core/types/models"
import {
  isCopilotAuthRetryStatus,
  refreshCopilotRequestToken,
} from "~/services/copilot/runtime"

export const getModels = async (
  runtime: State = state,
  signal?: AbortSignal,
  options: { allowAuthRefresh?: boolean } = {},
) => {
  const send = (activeRuntime: State) => {
    const url = `${copilotBaseUrl(activeRuntime)}/models`
    consola.info(`Fetching models from ${url}`)
    return fetch(url, {
      headers: copilotModelsHeaders(activeRuntime),
      signal,
    })
  }

  let response = await send(runtime)
  if (
    !response.ok
    && options.allowAuthRefresh !== false
    && isCopilotAuthRetryStatus(response.status)
  ) {
    const refreshed = await refreshCopilotRequestToken(runtime, { signal })
    if (refreshed) {
      await response.body?.cancel().catch(() => {})
      response = await send(refreshed)
    }
  }

  if (!response.ok) {
    const errorText = await response.clone().text()

    consola.error("Failed to get models response body", errorText)

    throw new HTTPError("Failed to get models", response)
  }

  return (await response.json()) as ModelsResponse
}

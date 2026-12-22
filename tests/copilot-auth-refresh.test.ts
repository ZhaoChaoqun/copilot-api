import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { invalidateConfigCache } from "@copilot-api/runtime/config"
import { state, type State } from "@copilot-api/runtime/state"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import type { ChatCompletionsPayload } from "~/lib/types/chat-completions"
import type { AnthropicMessagesPayload } from "~/lib/types/anthropic"
import type { ResponsesPayload } from "~/lib/types/responses"
import { HTTPError } from "~/lib/http/error"
import { createChatCompletions } from "~/services/copilot/create-chat-completions"
import { createEmbeddings } from "~/services/copilot/create-embeddings"
import { createMessages } from "~/services/copilot/create-messages"
import { createResponses } from "~/services/copilot/create-responses"
import { getModels } from "~/services/copilot/get-models"
import {
  clearCopilotAuthRefreshStateForTests,
  copilotRuntimeDependencies,
  refreshCopilotRequestToken,
} from "~/services/copilot/runtime"
import { closeAllPooledWebSockets } from "~/services/responses-websocket"

import { createResponsesResult } from "./fixtures/responses"

const originalFetch = globalThis.fetch
const originalConfigPath = PATHS.CONFIG_PATH
const originalDependencies = { ...copilotRuntimeDependencies }
const originalState = {
  accountType: state.accountType,
  copilotApiUrl: state.copilotApiUrl,
  copilotToken: state.copilotToken,
  githubToken: state.githubToken,
  githubTokenSource: state.githubTokenSource,
  macMachineId: state.macMachineId,
  vsCodeDeviceId: state.vsCodeDeviceId,
  vsCodeSessionId: state.vsCodeSessionId,
  vsCodeVersion: state.vsCodeVersion,
}

let configDir: string
let nowMs = 1_000_000

const authHeader = (init?: RequestInit): string | undefined => {
  const headers = init?.headers as Record<string, string> | undefined
  return headers?.Authorization ?? headers?.authorization
}

beforeEach(() => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-auth-refresh-"))
  PATHS.CONFIG_PATH = path.join(configDir, "config.json")
  fs.writeFileSync(PATHS.CONFIG_PATH, "{}")
  invalidateConfigCache()
  clearCopilotAuthRefreshStateForTests()
  nowMs = 1_000_000

  state.accountType = "enterprise"
  state.copilotApiUrl = "https://api.enterprise.githubcopilot.com"
  state.githubToken = "gho_active"
  state.githubTokenSource = "file"
  state.copilotToken = "stale-copilot-token"
  state.macMachineId = "machine-1"
  state.vsCodeDeviceId = "device-1"
  state.vsCodeSessionId = "session-1"
  state.vsCodeVersion = "1.150.0"

  copilotRuntimeDependencies.now = () => nowMs
  copilotRuntimeDependencies.setupCopilotToken = mock(
    (_deps, targetRuntime: State = state) => {
      targetRuntime.copilotToken = "fresh-copilot-token"
      return Promise.resolve(1800)
    },
  )
})

afterEach(() => {
  closeAllPooledWebSockets()
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch
  Object.assign(copilotRuntimeDependencies, originalDependencies)
  clearCopilotAuthRefreshStateForTests()

  PATHS.CONFIG_PATH = originalConfigPath
  invalidateConfigCache()
  fs.rmSync(configDir, { recursive: true, force: true })

  Object.assign(state, originalState)
})

describe("Copilot 401/403 token auto-refresh", () => {
  test("refreshes once across concurrent callers and respects cooldown", async () => {
    let resolveSetup: (() => void) | undefined
    let refreshCount = 0
    copilotRuntimeDependencies.setupCopilotToken = mock(
      (_deps, targetRuntime: State = state) =>
        new Promise<number>((resolve) => {
          refreshCount += 1
          resolveSetup = () => {
            targetRuntime.copilotToken = `fresh-${refreshCount}`
            resolve(1800)
          }
        }),
    )

    const staleA = { ...state }
    const staleB = { ...state }
    const first = refreshCopilotRequestToken(staleA)
    const second = refreshCopilotRequestToken(staleB)
    await Promise.resolve()
    resolveSetup?.()

    const [resultA, resultB] = await Promise.all([first, second])
    expect(refreshCount).toBe(1)
    expect(resultA?.copilotToken).toBe("fresh-1")
    expect(resultB?.copilotToken).toBe("fresh-1")

    // Another caller holding the old token immediately gets the already-refreshed one.
    const alreadyFresh = await refreshCopilotRequestToken({ ...staleA })
    expect(alreadyFresh?.copilotToken).toBe("fresh-1")
    expect(refreshCount).toBe(1)

    // Calling again with the new token within cooldown skips GitHub.
    const withinCooldown = await refreshCopilotRequestToken({
      ...state,
      copilotToken: "fresh-1",
    })
    expect(withinCooldown).toBeUndefined()
    expect(refreshCount).toBe(1)

    // After cooldown expires, a fresh 403 triggers another exchange.
    nowMs += 10_001
    const afterCooldown = refreshCopilotRequestToken({
      ...state,
      copilotToken: "fresh-1",
    })
    await Promise.resolve()
    resolveSetup?.()
    expect((await afterCooldown)?.copilotToken).toBe("fresh-2")
    expect(refreshCount).toBe(2)
  })

  test("retries getModels once on 403 and respects allowAuthRefresh: false", async () => {
    const seenTokens: Array<string | undefined> = []
    const fetchMock = mock(
      (_url: string | URL | Request, init?: RequestInit) => {
        const token = authHeader(init)
        seenTokens.push(token)
        if (token === "Bearer stale-copilot-token") {
          return Promise.resolve(new Response("forbidden\n", { status: 403 }))
        }
        return Promise.resolve(
          Response.json({ data: [], object: "list" }, { status: 200 }),
        )
      },
    )
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const result = await getModels(state)
    expect(result).toEqual({ data: [], object: "list" })
    expect(seenTokens).toEqual([
      "Bearer stale-copilot-token",
      "Bearer fresh-copilot-token",
    ])
    expect(copilotRuntimeDependencies.setupCopilotToken).toHaveBeenCalledTimes(
      1,
    )

    state.copilotToken = "stale-copilot-token"
    try {
      await getModels(state, undefined, { allowAuthRefresh: false })
      throw new Error("expected getModels to throw")
    } catch (error) {
      expect(error).toBeInstanceOf(HTTPError)
    }
    expect(copilotRuntimeDependencies.setupCopilotToken).toHaveBeenCalledTimes(
      1,
    )
  })

  test("retries createChatCompletions once on 403 and does not loop if retry still fails", async () => {
    let alwaysForbid = false
    const seenAuth: Array<string | undefined> = []
    const fetchMock = mock(
      (_url: string | URL | Request, init?: RequestInit) => {
        const token = authHeader(init)
        seenAuth.push(token)
        if (alwaysForbid || token === "Bearer stale-copilot-token") {
          return Promise.resolve(new Response("forbidden\n", { status: 403 }))
        }
        return Promise.resolve(
          Response.json({
            choices: [
              {
                finish_reason: "stop",
                index: 0,
                message: { content: "OK", role: "assistant" },
              },
            ],
            created: 1,
            id: "chat_1",
            model: "gemini-4-neon",
            object: "chat.completion",
          }),
        )
      },
    )
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const payload: ChatCompletionsPayload = {
      messages: [{ content: "hi", role: "user" }],
      model: "gemini-4-neon",
    }
    const response = await createChatCompletions(payload, {
      requestId: "req-1",
    })
    expect("choices" in response && response.choices[0].message.content).toBe(
      "OK",
    )
    expect(seenAuth).toEqual([
      "Bearer stale-copilot-token",
      "Bearer fresh-copilot-token",
    ])

    // If the refreshed token still returns 403, fail after the single retry.
    nowMs += 20_000
    state.copilotToken = "stale-copilot-token"
    alwaysForbid = true
    seenAuth.length = 0
    try {
      await createChatCompletions(payload, { requestId: "req-2" })
      throw new Error("expected createChatCompletions to throw")
    } catch (error) {
      expect(error).toBeInstanceOf(HTTPError)
    }
    expect(seenAuth).toEqual([
      "Bearer stale-copilot-token",
      "Bearer fresh-copilot-token",
    ])
  })

  test("retries createMessages and createEmbeddings once on 401/403", async () => {
    const fetchMock = mock(
      (url: string | URL | Request, init?: RequestInit) => {
        const token = authHeader(init)
        if (token === "Bearer stale-copilot-token") {
          return Promise.resolve(new Response("forbidden", { status: 401 }))
        }
        const requestUrl =
          typeof url === "string" ? url
          : url instanceof URL ? url.toString()
          : url.url
        if (requestUrl.endsWith("/embeddings")) {
          return Promise.resolve(
            Response.json({
              data: [{ embedding: [0.1], index: 0, object: "embedding" }],
              model: "text-embedding-3-small",
              object: "list",
              usage: { prompt_tokens: 1, total_tokens: 1 },
            }),
          )
        }
        return Promise.resolve(
          Response.json({
            content: [{ text: "OK", type: "text" }],
            id: "msg_1",
            model: "claude-opus-4.5",
            role: "assistant",
            stop_reason: "end_turn",
            stop_sequence: null,
            type: "message",
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
        )
      },
    )
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const messagesPayload = {
      max_tokens: 16,
      messages: [{ content: "hi", role: "user" }],
      model: "claude-opus-4.5",
    } as AnthropicMessagesPayload
    const msgResp = await createMessages(messagesPayload, undefined, {
      requestId: "req-m1",
    })
    expect("id" in msgResp && msgResp.id).toBe("msg_1")

    nowMs += 20_000
    state.copilotToken = "stale-copilot-token"
    const embResp = await createEmbeddings({
      input: ["hello"],
      model: "text-embedding-3-small",
    })
    expect(embResp.data).toHaveLength(1)
    expect(copilotRuntimeDependencies.setupCopilotToken).toHaveBeenCalledTimes(
      2,
    )
  })

  test("retries createResponses over HTTP on 403", async () => {
    const seenAuth: Array<string | undefined> = []
    const fetchMock = mock(
      (_url: string | URL | Request, init?: RequestInit) => {
        const token = authHeader(init)
        seenAuth.push(token)
        if (token === "Bearer stale-copilot-token") {
          return Promise.resolve(new Response("forbidden", { status: 403 }))
        }
        return Promise.resolve(
          Response.json(createResponsesResult("gpt-6.3-astra")),
        )
      },
    )
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const result = await createResponses(
      { input: "hello", model: "gpt-6.3-astra" } as ResponsesPayload,
      {
        initiator: "user",
        requestId: "req-r1",
        transport: "http",
        vision: false,
      },
    )
    expect("id" in result && result.model).toBe("gpt-6.3-astra")
    expect(seenAuth).toEqual([
      "Bearer stale-copilot-token",
      "Bearer fresh-copilot-token",
    ])
  })

  test("retries createResponses over WebSocket when handshake returns 403", async () => {
    const seenTokens: Array<string | null> = []
    const server = Bun.serve({
      fetch(req, srv) {
        const auth = req.headers.get("authorization")
        seenTokens.push(auth)
        if (auth === "Bearer stale-copilot-token") {
          return new Response("forbidden", { status: 403 })
        }
        if (srv.upgrade(req)) return
        return new Response("upgrade failed", { status: 400 })
      },
      hostname: "127.0.0.1",
      port: 0,
      websocket: {
        message(ws) {
          ws.send(
            JSON.stringify({
              response: createResponsesResult("gpt-6.3-astra"),
              sequence_number: 0,
              type: "response.completed",
            }),
          )
        },
      },
    })

    try {
      state.copilotApiUrl = `http://127.0.0.1:${server.port}`
      const stream = await createResponses(
        {
          input: "hello",
          model: "gpt-6.3-astra",
          stream: true,
        } as ResponsesPayload,
        {
          initiator: "user",
          requestId: "req-ws-1",
          transport: "websocket",
          vision: false,
        },
      )

      const events: Array<string | undefined> = []
      for await (const chunk of stream as AsyncIterable<{ event?: string }>) {
        events.push(chunk.event)
      }
      expect(events).toEqual(["response.completed"])
      expect(seenTokens).toEqual([
        "Bearer stale-copilot-token",
        "Bearer fresh-copilot-token",
      ])
    } finally {
      closeAllPooledWebSockets()
      void server.stop(true)
    }
  })
})

import { SIGN_IN_MESSAGE } from "./credential.mjs"
import { CODES } from "./errors.mjs"

export const SHADOWBOT_BASE_URL = "https://api.winrobot360.com"
export const SHADOWBOT_CHAT_COMPLETIONS_PATH = "/api/rpa-ai/v1/chat/completions"
export const SHADOWBOT_CHAT_RESPONSES_PATH = "/api/rpa-ai/v1/chat/responses"
export const SHADOWBOT_NATIVE_CHAT_PATH = "/api/v1/ai/chat"
export const SHADOWBOT_ROLE_CODE = "copilot"
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000

const NATIVE_ROLE_CODES = Object.freeze({
  "deepseek-v4.1-flash-1017": "copilot",
  "deepseek-v4.1-flash-1017-magic": "magic-block",
})

export class ShadowBotCloudError extends Error {
  constructor(message, { status = 0, code = CODES.upstreamError, retryAfter = "" } = {}) {
    super(message)
    this.name = "ShadowBotCloudError"
    this.status = status
    this.code = code
    this.retryAfter = retryAfter
  }
}

export function chatPathForModel(modelId) {
  if (Object.hasOwn(NATIVE_ROLE_CODES, modelId)) return SHADOWBOT_NATIVE_CHAT_PATH
  return String(modelId || "").startsWith("gpt-") ? SHADOWBOT_CHAT_RESPONSES_PATH : SHADOWBOT_CHAT_COMPLETIONS_PATH
}

function absoluteUrl(baseURL, apiPath) {
  const pathText = String(apiPath || "")
  if (/^https?:\/\//iu.test(pathText)) return pathText
  return `${baseURL}/${pathText.replace(/^\/+/u, "")}`
}

function messageOf(payload, fallback) {
  const candidates = [payload?.msg, payload?.error?.message, payload?.message, payload?.Message, payload?.detail]
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim()
  }
  return fallback
}

function nestedPayloadOf(payload) {
  return payload?.data && typeof payload.data === "object" ? payload.data : {}
}

function textOfContent(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((contentPart) => (contentPart && typeof contentPart === "object" && contentPart.type === "text" ? String(contentPart.text || "") : ""))
    .join("")
}

function requestSignalOf(signal, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return signal
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
}

export function usageOf(usage) {
  const promptTokens = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? 0) || 0
  const completionTokens = Number(usage?.completion_tokens ?? usage?.output_tokens ?? 0) || 0
  const totalTokens = Number(usage?.total_tokens ?? usage?.total ?? 0) || promptTokens + completionTokens
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
  }
}

function assertPayloadSucceeded(payload, responseRecord) {
  const nestedPayload = nestedPayloadOf(payload)
  const payloadCode = payload?.code ?? nestedPayload.code
  const payloadSuccess = payload?.success ?? nestedPayload.success
  const payloadFailed = payloadSuccess === false || (payloadCode !== undefined && Number(payloadCode) !== 200)
  if (!payloadFailed) return

  const numericCode = Number(payloadCode)
  const failureMessage = messageOf(payload, "") || messageOf(nestedPayload, "") || `ShadowBot 云端返回失败（code ${payloadCode}）`
  if (numericCode === 401 || numericCode === 403) {
    throw new ShadowBotCloudError(failureMessage, { status: 401, code: CODES.signInRequired })
  }
  if (numericCode === 429) {
    throw new ShadowBotCloudError(failureMessage, {
      status: 429,
      code: CODES.upstreamError,
      retryAfter: responseRecord?.retryAfter || "",
    })
  }
  throw new ShadowBotCloudError(failureMessage, { status: 502, code: CODES.upstreamError })
}

function responsesContentOf(outputItems) {
  const textParts = []
  let foundMessage = false
  for (const outputItem of outputItems) {
    if (!outputItem || typeof outputItem !== "object") continue
    if (outputItem.type !== "message" && outputItem.role !== "assistant") continue
    foundMessage = true
    if (!Array.isArray(outputItem.content)) continue
    for (const contentPart of outputItem.content) {
      if (!contentPart || typeof contentPart !== "object") continue
      if (contentPart.type === "output_text" && typeof contentPart.text === "string") textParts.push(contentPart.text)
    }
  }
  return foundMessage ? textParts.join("") : null
}

function toolCallsOf(message) {
  const toolCalls = []
  if (Array.isArray(message?.tool_calls)) {
    for (const toolCall of message.tool_calls) {
      const functionRecord = toolCall?.function && typeof toolCall.function === "object" ? toolCall.function : {}
      if (!functionRecord.name) continue
      toolCalls.push({
        id: String(toolCall.id || ""),
        type: "function",
        function: {
          name: String(functionRecord.name),
          arguments: typeof functionRecord.arguments === "string" ? functionRecord.arguments : JSON.stringify(functionRecord.arguments ?? {}),
        },
      })
    }
  }
  const legacyFunctionCall = message?.function_call
  if (legacyFunctionCall?.name) {
    toolCalls.push({
      id: "",
      type: "function",
      function: {
        name: String(legacyFunctionCall.name),
        arguments:
          typeof legacyFunctionCall.arguments === "string"
            ? legacyFunctionCall.arguments
            : JSON.stringify(legacyFunctionCall.arguments ?? {}),
      },
    })
  }
  return toolCalls
}

function responsesToolCallsOf(outputItems) {
  const toolCalls = []
  for (const outputItem of outputItems) {
    if (!outputItem || typeof outputItem !== "object" || outputItem.type !== "function_call" || !outputItem.name) continue
    toolCalls.push({
      id: String(outputItem.call_id || outputItem.id || ""),
      type: "function",
      function: {
        name: String(outputItem.name),
        arguments: typeof outputItem.arguments === "string" ? outputItem.arguments : JSON.stringify(outputItem.arguments ?? {}),
      },
    })
  }
  return toolCalls
}

export function parseChatCompletion(payload, responseRecord = {}) {
  assertPayloadSucceeded(payload, responseRecord)

  const nestedPayload = nestedPayloadOf(payload)
  const choices = Array.isArray(payload?.choices)
    ? payload.choices
    : Array.isArray(nestedPayload.choices)
      ? nestedPayload.choices
      : null
  const outputItems = Array.isArray(payload?.output)
    ? payload.output
    : Array.isArray(nestedPayload.output)
      ? nestedPayload.output
      : null
  const model = String(payload?.model ?? nestedPayload.model ?? "")
  const usage = usageOf(payload?.usage ?? nestedPayload.usage)

  if (choices && choices.length > 0) {
    const choice = choices[0] || {}
    const message = choice.message && typeof choice.message === "object" ? choice.message : {}
    const toolCalls = toolCallsOf(message)
    const reasoningField = [message.reasoning_content, message.reasoning].find((value) => typeof value === "string")
    return {
      content: textOfContent(message.content),
      reasoning: reasoningField || "",
      toolCalls,
      finishReason:
        typeof choice.finish_reason === "string" && choice.finish_reason
          ? choice.finish_reason
          : toolCalls.length > 0
            ? "tool_calls"
            : "stop",
      usage,
      model,
    }
  }

  if (outputItems) {
    const content = responsesContentOf(outputItems)
    const toolCalls = responsesToolCallsOf(outputItems)
    if (content !== null || toolCalls.length > 0) {
      const responseStatus = String(payload?.status ?? nestedPayload.status ?? "")
      return {
        content: content || "",
        reasoning: "",
        toolCalls,
        finishReason: toolCalls.length > 0 ? "tool_calls" : responseStatus === "incomplete" ? "length" : "stop",
        usage,
        model,
      }
    }
  }

  throw new ShadowBotCloudError("ShadowBot 云端响应缺少 choices 或 output", {
    status: 502,
    code: CODES.upstreamError,
  })
}

function messagesOf(messages, input) {
  if (Array.isArray(messages) && messages.length > 0) return messages
  const inputText = String(input ?? "")
  if (inputText.trim()) return [{ role: "user", content: inputText }]
  return null
}

function nativeUserTextOf(messages) {
  return messages
    .map((messageRecord) => {
      const role = String(messageRecord?.role || "")
      const text = textOfContent(messageRecord?.content)
      if (!text) return ""
      if (role === "system") return `[系统]\n${text}`
      if (role === "assistant") return `助手：${text}`
      if (role === "tool" || role === "function") return `【工具结果】\n${text}`
      return `用户：${text}`
    })
    .filter(Boolean)
    .join("\n\n")
}

function responsesToolOf(toolRecord) {
  const functionRecord = toolRecord?.function && typeof toolRecord.function === "object" ? toolRecord.function : toolRecord
  if (!functionRecord?.name) return null
  return {
    type: "function",
    name: String(functionRecord.name),
    ...(functionRecord.description ? { description: String(functionRecord.description) } : {}),
    ...(functionRecord.parameters ? { parameters: functionRecord.parameters } : {}),
    ...(functionRecord.strict === undefined ? {} : { strict: functionRecord.strict }),
  }
}

function responsesToolChoiceOf(toolChoice) {
  if (typeof toolChoice === "string") return toolChoice
  const functionName = toolChoice?.function?.name || toolChoice?.name
  return functionName ? { type: "function", name: String(functionName) } : undefined
}

function responsesMessagesOf(messageList) {
  const items = []
  for (const messageRecord of Array.isArray(messageList) ? messageList : []) {
    const role = String(messageRecord?.role || "user")
    const contentText = textOfContent(messageRecord?.content)
    if (role === "assistant") {
      const callTexts = (Array.isArray(messageRecord?.tool_calls) ? messageRecord.tool_calls : [])
        .map((toolCall) => {
          const toolName = String(toolCall?.function?.name || toolCall?.name || "").trim()
          if (!toolName) return ""
          const rawArguments = toolCall?.function?.arguments ?? toolCall?.arguments
          const argumentsText = typeof rawArguments === "string" ? rawArguments : JSON.stringify(rawArguments ?? {})
          return `调用工具 ${toolName}，参数 ${argumentsText || "{}"}`
        })
        .filter(Boolean)
      const text = [contentText, ...callTexts].filter(Boolean).join("\n")
      items.push({ role: "assistant", content: text || " " })
      continue
    }
    if (role === "tool" || role === "function") {
      const toolName = String(messageRecord?.name || messageRecord?.tool_call_id || "工具").trim()
      items.push({ role: "user", content: `【工具结果 ${toolName}】\n${contentText}` })
      continue
    }
    const normalizedRole = ["system", "developer", "user", "assistant"].includes(role) ? role : "user"
    items.push({ role: normalizedRole, content: contentText || " " })
  }
  const merged = []
  for (const item of items) {
    const previous = merged[merged.length - 1]
    if (previous && previous.role === item.role) previous.content = `${previous.content}\n\n${item.content}`
    else merged.push(item)
  }
  return merged
}

function requestBodyOf({ model, messageList, nativeChat, roleCode, nativeRoleCode, temperature, tools, toolChoice, maxTokens, reasoningEffort }) {
  if (nativeChat) {
    return { user: nativeUserTextOf(messageList), recordList: [], roleCode: nativeRoleCode }
  }
  const responsesApi = chatPathForModel(model) === SHADOWBOT_CHAT_RESPONSES_PATH
  const body = { roleCode, model, stream: false, messages: responsesApi ? responsesMessagesOf(messageList) : messageList }
  if (Number.isFinite(temperature)) body.temperature = temperature
  if (Number.isFinite(maxTokens) && maxTokens > 0) body.max_tokens = maxTokens
  if (reasoningEffort) body.reasoning_effort = reasoningEffort
  const toolRecords = Array.isArray(tools) ? tools.map(responsesApi ? responsesToolOf : (toolRecord) => toolRecord).filter(Boolean) : []
  if (toolRecords.length > 0) {
    body.tools = toolRecords
    const requestToolChoice = responsesApi ? responsesToolChoiceOf(toolChoice) : toolChoice
    if (requestToolChoice !== undefined) body.tool_choice = requestToolChoice
  }
  return body
}

export function createTransport({
  baseURL = SHADOWBOT_BASE_URL,
  fetchImpl = fetch,
  token = "",
  defaultHeaders = {},
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  signal,
} = {}) {
  if (!baseURL) throw new Error("createTransport 需要 baseURL")
  if (typeof fetchImpl !== "function") throw new Error("createTransport 需要 fetchImpl")

  const normalizedBaseURL = String(baseURL).replace(/\/+$/u, "")

  async function request(
    apiPath,
    {
      method = "GET",
      body,
      headers = {},
      token: requestToken = token,
      signal: requestSignal = signal,
      timeoutMs = requestTimeoutMs,
    } = {},
  ) {
    if (!String(apiPath || "").trim()) throw new Error("request 需要 path")

    const requestHeaders = new Headers({ accept: "application/json", ...defaultHeaders, ...headers })
    const bearerToken = String(requestToken || "").trim()
    if (bearerToken) requestHeaders.set("authorization", `Bearer ${bearerToken}`)

    let requestBody
    if (body !== undefined) {
      requestBody = typeof body === "string" ? body : JSON.stringify(body)
      if (!requestHeaders.has("content-type")) requestHeaders.set("content-type", "application/json")
    }

    let response
    try {
      response = await fetchImpl(absoluteUrl(normalizedBaseURL, apiPath), {
        method,
        headers: requestHeaders,
        body: requestBody,
        signal: requestSignalOf(requestSignal, timeoutMs),
      })
    } catch (requestError) {
      if (requestError?.name === "AbortError") throw requestError
      if (requestError?.name === "TimeoutError") {
        throw new ShadowBotCloudError(`请求 ShadowBot 云端超时（${normalizedBaseURL}）`, {
          status: 504,
          code: CODES.upstreamTimeout,
        })
      }
      throw new ShadowBotCloudError(`连不上 ShadowBot 云端（${normalizedBaseURL}）：${String(requestError?.message || requestError)}`, {
        status: 0,
        code: CODES.upstreamUnavailable,
      })
    }

    const responseText = await response.text()
    let responseData = null
    try {
      responseData = responseText ? JSON.parse(responseText) : null
    } catch {}

    return {
      status: response.status,
      ok: response.ok,
      text: responseText,
      data: responseData,
      retryAfter: response.headers.get("retry-after") || "",
    }
  }

  async function chat({
    model,
    messages,
    input,
    token: chatToken = token,
    roleCode = SHADOWBOT_ROLE_CODE,
    signal: chatSignal = signal,
    temperature,
    tools,
    toolChoice,
    maxTokens,
    reasoningEffort,
  } = {}) {
    const modelId = String(model || "").trim()
    if (!modelId) {
      throw new ShadowBotCloudError("缺少模型 ID", { status: 400, code: CODES.invalidRequest })
    }
    const messageList = messagesOf(messages, input)
    if (!messageList) {
      throw new ShadowBotCloudError("没有可发送的文本", { status: 400, code: CODES.invalidRequest })
    }
    if (!String(chatToken || "").trim()) {
      throw new ShadowBotCloudError(SIGN_IN_MESSAGE, { status: 401, code: CODES.signInRequired })
    }

    const nativeChat = Object.hasOwn(NATIVE_ROLE_CODES, modelId)
    const responseRecord = await request(chatPathForModel(modelId), {
      method: "POST",
      token: chatToken,
      signal: chatSignal,
      body: requestBodyOf({
        model: modelId,
        messageList,
        nativeChat,
        roleCode,
        nativeRoleCode: NATIVE_ROLE_CODES[modelId] || roleCode,
        temperature,
        tools,
        toolChoice,
        maxTokens,
        reasoningEffort,
      }),
    })

    if (!responseRecord.ok) {
      const failureMessage = messageOf(responseRecord.data, `ShadowBot 云端返回 HTTP ${responseRecord.status}`)
      const failureStatus = responseRecord.status === 401 || responseRecord.status === 403 ? 401 : responseRecord.status
      throw new ShadowBotCloudError(failureMessage, {
        status: failureStatus,
        code: failureStatus === 401 ? CODES.signInRequired : CODES.upstreamError,
        retryAfter: responseRecord.retryAfter,
      })
    }

    return parseChatCompletion(responseRecord.data, responseRecord)
  }

  return { baseURL: normalizedBaseURL, request, chat }
}

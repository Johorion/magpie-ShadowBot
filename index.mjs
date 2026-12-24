import crypto from "node:crypto"
import { readFileSync } from "node:fs"

import { fetchAccountProfile, fetchChatQuota, verifyShadowBotToken } from "./src/account-info.mjs"
import {
  SHADOWBOT_CONSOLE_LOGIN_URL,
  SHADOWBOT_REGISTER_URL,
  browserLogin,
} from "./src/browser-login.mjs"
import { resolveShadowBotToken } from "./src/credential.mjs"
import { SIGN_IN_MESSAGE, resolveShadowBotTokenList } from "./src/credential.mjs"
import { CODES, jsonError, notImplemented, signInRequired } from "./src/errors.mjs"
import { LOCAL_IMPORT_HINT, importLocalCredentials } from "./src/local-import.mjs"
import {
  MODEL_IDS,
  PROVIDER,
  PROVIDER_NAME,
  PROVIDER_SDK,
  mergeModelRecord,
  modelsForCatalog,
  resolveModelId,
} from "./src/models.mjs"
import {
  SHADOWBOT_BASE_URL,
  ShadowBotCloudError,
  createTransport,
  usageOf,
} from "./src/transport.mjs"

const packageManifest = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))

const DEFAULT_MODEL_ID = "deepseek-v4.1-flash"

function requestPathname(requestInput) {
  const requestUrl =
    typeof requestInput === "string"
      ? requestInput
      : requestInput instanceof URL
        ? requestInput.toString()
        : String(requestInput?.url || "")
  if (!requestUrl) return ""
  try {
    return new URL(requestUrl).pathname
  } catch {
    return requestUrl.split(/[?#]/u)[0] || ""
  }
}

function modelList() {
  return {
    object: "list",
    data: MODEL_IDS.map((modelId) => ({
      id: modelId,
      object: "model",
      owned_by: PROVIDER_NAME,
    })),
  }
}

function completionPayload(modelId, completion) {
  const message = { role: "assistant", content: completion.content }
  if (completion.reasoning) message.reasoning_content = completion.reasoning
  if (completion.toolCalls?.length) message.tool_calls = completion.toolCalls
  const payload = {
    id: `chatcmpl-${crypto.randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: completion.model || modelId,
    choices: [
      {
        index: 0,
        message,
        finish_reason: completion.finishReason || (completion.toolCalls?.length ? "tool_calls" : "stop"),
      },
    ],
  }
  const usage = usageOf(completion.usage)
  if (usage) payload.usage = usage
  return payload
}

function streamPayload(modelId, completion) {
  const messageId = `chatcmpl-${crypto.randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  const delta = { role: "assistant", content: completion.content }
  if (completion.reasoning) delta.reasoning_content = completion.reasoning
  if (completion.toolCalls?.length) {
    delta.tool_calls = completion.toolCalls.map((toolCall, toolCallIndex) => ({ index: toolCallIndex, ...toolCall }))
  }
  const firstChunk = {
    id: messageId,
    object: "chat.completion.chunk",
    created,
    model: completion.model || modelId,
    choices: [{ index: 0, delta, finish_reason: null }],
  }
  const finalChunk = {
    id: messageId,
    object: "chat.completion.chunk",
    created,
    model: completion.model || modelId,
    choices: [
      {
        index: 0,
        delta: {},
        finish_reason: completion.finishReason || (completion.toolCalls?.length ? "tool_calls" : "stop"),
      },
    ],
  }
  const usage = usageOf(completion.usage)
  if (usage) finalChunk.usage = usage
  return `data: ${JSON.stringify(firstChunk)}\n\ndata: ${JSON.stringify(finalChunk)}\n\ndata: [DONE]\n\n`
}

function errorResponse(error) {
  if (error instanceof ShadowBotCloudError) {
    if (error.passthrough) {
      const status = error.upstreamStatus || error.status
      const headers = {}
      if (error.contentType) headers["content-type"] = error.contentType
      if (error.retryAfter) headers["retry-after"] = error.retryAfter
      if (status === 402) headers["X-Magpie-Sign-In"] = "kept"
      else if (status === 401 && error.signIn === "expired") headers["X-Magpie-Sign-In"] = "expired"
      return new Response(error.rawBody ?? "", { status, headers })
    }
    const status = error.status >= 400 && error.status <= 599 ? error.status : 502
    const headers = {}
    if (status === 402) headers["X-Magpie-Sign-In"] = "kept"
    else if (status === 401 && error.signIn === "expired") headers["X-Magpie-Sign-In"] = "expired"
    if (status === 429 && error.retryAfter) headers["retry-after"] = error.retryAfter
    return jsonError(status, error.message, error.code || CODES.upstreamError, undefined, headers)
  }
  return jsonError(502, String(error?.message || error), CODES.upstreamError)
}

async function tokenFromAuth(getAuth) {
  let auth
  try {
    auth = await getAuth()
  } catch {
    auth = undefined
  }
  return resolveShadowBotToken(auth)
}

const QUOTA_OR_AUTH_STATUS = new Set([401, 402])

function isSwitchableError(error) {
  if (!(error instanceof ShadowBotCloudError)) return false
  return QUOTA_OR_AUTH_STATUS.has(error.status)
}

async function buildAccountPool(getAuth) {
  let auth
  try {
    auth = await getAuth()
  } catch {
    auth = undefined
  }
  const entries = resolveShadowBotTokenList(auth)
  return entries.map((entry) => entry.token)
}

function refreshLabelOf(refreshAt) {
  const match = /^\d{4}-(\d{2}-\d{2})[ T](\d{2}:\d{2})/u.exec(String(refreshAt || ""))
  return match ? `${match[1]} ${match[2]}` : ""
}

function numericFieldOf(value) {
  if (value === undefined || value === null || value === "") return undefined
  const numericValue = Number(value)
  return Number.isFinite(numericValue) ? numericValue : undefined
}

function maxTokensOf(body) {
  for (const fieldValue of [body.max_tokens, body.max_completion_tokens, body.max_output_tokens]) {
    const numericValue = numericFieldOf(fieldValue)
    if (numericValue !== undefined) return numericValue
  }
  return undefined
}

function reasoningEffortOf(body) {
  const effort = body.reasoning_effort ?? body.reasoningEffort ?? body.reasoning?.effort
  return typeof effort === "string" && effort.trim() ? effort.trim() : undefined
}

function providerConfigModels(userModels) {
  const mergedModels = {}
  const defaultModels = modelsForCatalog()
  const userModelById = new Map()
  if (Array.isArray(userModels)) {
    const defaultModelIds = Object.keys(defaultModels)
    userModels.forEach((userModel, modelIndex) => {
      if (!userModel || typeof userModel !== "object") return
      const modelId = userModel.id || defaultModelIds[modelIndex]
      if (modelId) userModelById.set(modelId, userModel)
    })
  } else if (userModels && typeof userModels === "object") {
    for (const [modelId, userModel] of Object.entries(userModels)) {
      if (userModel && typeof userModel === "object") userModelById.set(modelId, userModel)
    }
  }
  for (const [modelId, defaultModel] of Object.entries(defaultModels)) {
    const userModel = userModelById.get(modelId)
    mergedModels[modelId] =
      userModel && typeof userModel === "object" ? mergeModelRecord(defaultModel, userModel, modelId) : defaultModel
  }
  for (const [modelId, userModel] of userModelById) {
    if (!mergedModels[modelId]) mergedModels[modelId] = { ...userModel, id: userModel.id || modelId }
  }
  return mergedModels
}

export const ShadowBotPlugin = async (_ctx = {}, options = {}) => {
  const fetchImpl = typeof options.fetchImpl === "function" ? options.fetchImpl : fetch
  const browserLoginImpl = typeof options.browserLoginImpl === "function" ? options.browserLoginImpl : browserLogin
  const localImportImpl = typeof options.localImportImpl === "function" ? options.localImportImpl : importLocalCredentials
  const browserLoginOptions = options.browserLoginOptions || {}
  const localImportOptions = options.localImportOptions || {}
  const consoleLoginUrl = browserLoginOptions.url || SHADOWBOT_CONSOLE_LOGIN_URL

  async function verifyCloudToken(token, verificationOptions) {
    const verificationSignal = verificationOptions?.signal ?? verificationOptions
    return verifyShadowBotToken(token, { fetchImpl, signal: verificationSignal })
  }

  async function accountProfileOf(token, signal) {
    return fetchAccountProfile(token, { fetchImpl, signal })
  }

  function loginSuccess({ token, profile, fallbackAccountId, metadata }) {
    return {
      type: "success",
      access: token,
      expires: 0,
      accountId: profile.accountId || fallbackAccountId,
      metadata: {
        ...metadata,
        plan: profile.plan,
        expiresAt: profile.expiresAt,
        remainDays: profile.remainDays,
      },
    }
  }

  function startBrowserLogin(signal) {
    return Promise.resolve()
      .then(() => browserLoginImpl({ ...browserLoginOptions, signal, verifyToken: verifyCloudToken }))
      .catch((error) => ({ type: "failed", error: String(error?.message || error) }))
  }

  async function authorizeBrowserLogin() {
    const loginController = new AbortController()
    const loginPromise = startBrowserLogin(loginController.signal)
    return {
      url: consoleLoginUrl,
      method: "auto",
      opened: true,
      instructions:
        `已打开 ShadowBot 控制台登录页：在窗口里手动登录，插件会自动读取 token 并用账号资料接口校验一次，不需要复制任何内容。` +
        `没有影刀账号时，登录卡片上已补出「注册」入口，也可以直接打开 ${SHADOWBOT_REGISTER_URL} 注册，注册完成后回到登录页登录即可。`,
      close: () => loginController.abort(),
      async callback(_value, callbackOptions = {}) {
        const callbackSignal = callbackOptions?.signal
        const abortOnSignal = () => loginController.abort()
        if (callbackSignal?.aborted) loginController.abort()
        else callbackSignal?.addEventListener?.("abort", abortOnSignal, { once: true })
        try {
          const loginResult = await loginPromise
          if (loginResult?.type !== "success") return loginResult
          const token = String(loginResult.access || "")
          const profileResult = await accountProfileOf(token, callbackSignal)
          if (!profileResult.ok && profileResult.reason === "auth") {
            return { type: "failed", error: "浏览器里的 ShadowBot 登录态已失效，请重新登录" }
          }
          const profile = profileResult.ok
            ? profileResult.profile
            : { accountId: "", plan: "", expiresAt: "", remainDays: 0 }
          return loginSuccess({ token, profile, fallbackAccountId: "ShadowBot", metadata: { source: "browser" } })
        } finally {
          callbackSignal?.removeEventListener?.("abort", abortOnSignal)
          loginController.abort()
        }
      },
    }
  }

  async function authorizeLocalImport() {
    return {
      url: "",
      method: "auto",
      opened: true,
      instructions: "正在读取本机 ShadowBot 登录态…",
      async callback(_value, callbackOptions = {}) {
        const callbackSignal = callbackOptions?.signal
        let imported
        try {
          imported = await localImportImpl({ fetchImpl, ...localImportOptions, signal: callbackSignal })
        } catch (error) {
          return { type: "failed", error: String(error?.message || error) }
        }
        const credentials = Array.isArray(imported?.credentials) ? imported.credentials : []
        if (imported?.ok === false && credentials.length === 0) {
          return { type: "failed", error: imported.error || LOCAL_IMPORT_HINT }
        }
        const validCredentials = []
        let sawNetworkFailure = false
        for (const credential of credentials) {
          const profileResult = await accountProfileOf(credential.token, callbackSignal)
          if (!profileResult.ok && profileResult.reason !== "auth") sawNetworkFailure = true
          if (profileResult.ok && profileResult.profile.accountId) {
            validCredentials.push({ credential, profile: profileResult.profile })
          }
        }
        if (validCredentials.length === 0) {
          return {
            type: "failed",
            error: sawNetworkFailure
              ? "连不上 ShadowBot 云端，无法校验本机 token，请检查网络后重试"
              : "本机 ShadowBot 登录态已过期，请改用「浏览器登录」",
          }
        }
        const [current] = validCredentials
        return loginSuccess({
          token: current.credential.token,
          profile: current.profile,
          fallbackAccountId: current.credential.label,
          metadata: { source: current.credential.source },
        })
      },
    }
  }

  async function importAccounts(_texts, { signal } = {}) {
    if (signal?.aborted) return [{ type: "failed", error: "已取消" }]
    const results = []
    const importedTokens = new Set()
    let localResult = null
    try {
      localResult = await localImportImpl({ fetchImpl, ...localImportOptions, signal })
    } catch {
      if (signal?.aborted) return [{ type: "failed", error: "已取消" }]
      localResult = null
    }
    for (const credential of Array.isArray(localResult?.credentials) ? localResult.credentials : []) {
      if (signal?.aborted) return [{ type: "failed", error: "已取消" }]
      if (importedTokens.has(credential.token)) continue
      let profileResult
      try {
        profileResult = await accountProfileOf(credential.token, signal)
      } catch {
        if (signal?.aborted) return [{ type: "failed", error: "已取消" }]
        continue
      }
      if (!profileResult.ok || !profileResult.profile.accountId) continue
      importedTokens.add(credential.token)
      results.push(
        loginSuccess({
          token: credential.token,
          profile: profileResult.profile,
          fallbackAccountId: credential.label,
          metadata: { source: credential.source },
        }),
      )
    }

    if (results.length > 0) return results
    if (signal?.aborted) return [{ type: "failed", error: "已取消" }]
    return [{ type: "failed", error: localResult?.error || LOCAL_IMPORT_HINT }]
  }

  return {
    async config(providerConfig) {
      providerConfig.provider ??= {}
      const PROVIDER_WEBSITE = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).magpie.providers.shadowbot.website
      const existingProvider =
        providerConfig.provider[PROVIDER] && typeof providerConfig.provider[PROVIDER] === "object"
          ? providerConfig.provider[PROVIDER]
          : {}
      providerConfig.provider[PROVIDER] = {
        ...existingProvider,
        name: existingProvider.name || PROVIDER_NAME,
        npm: existingProvider.npm || PROVIDER_SDK,
        api: existingProvider.api || SHADOWBOT_BASE_URL,
        models: providerConfigModels(existingProvider.models),
        website: existingProvider.website || PROVIDER_WEBSITE,
      }
    },

    auth: {
      provider: PROVIDER,
      icon: packageManifest.magpie?.icon,
      maxConcurrency: packageManifest.magpie?.maxConcurrency,

      methods: [
        {
          type: "oauth",
          label: "浏览器登录",
          authorize: authorizeBrowserLogin,
        },
        {
          type: "oauth",
          label: "从本机导入",
          authorize: authorizeLocalImport,
        },
      ],

      import: importAccounts,

      async usage(getAuth, _provider, usageOptions = {}) {
        const tokenState = await tokenFromAuth(getAuth)
        if (!tokenState.ok) return { error: tokenState.error.message, signIn: "kept", windows: [] }
        const usageSignal = usageOptions?.signal
        const [profileResult, copilotResult, magicResult] = await Promise.all([
          accountProfileOf(tokenState.token, usageSignal),
          fetchChatQuota(tokenState.token, { fetchImpl, signal: usageSignal, roleCode: "copilot" }),
          fetchChatQuota(tokenState.token, { fetchImpl, signal: usageSignal, roleCode: "magic-block" }),
        ])
        const usageWindows = []
        for (const [windowName, quotaResult] of [
          ["AI对话次数", copilotResult],
          ["影刀指令次数", magicResult],
        ]) {
          if (!quotaResult.ok) continue
          const quotaRecord = quotaResult.quota
          const usedPercent = Math.round((quotaRecord.used / quotaRecord.limit) * 10000) / 100
          const refreshLabel = refreshLabelOf(quotaRecord.refreshAt)
          usageWindows.push({
            name: windowName,
            used: usedPercent,
            amount: quotaRecord.used,
            limit: quotaRecord.limit,
            unit: "次",
            display: refreshLabel
              ? `剩余 ${quotaRecord.available} 次 · ${refreshLabel} 刷新`
              : `剩余 ${quotaRecord.available} 次`,
          })
        }
        const quotaAuthFailed = [copilotResult, magicResult].some((result) => !result.ok && result.reason === "auth")
        if (!profileResult.ok && profileResult.reason === "auth") {
          return { error: "ShadowBot 登录态已失效，请重新登录", signIn: "expired", windows: usageWindows }
        }
        if (!profileResult.ok) {
          const errorMessage =
            profileResult.reason === "network"
              ? "连不上 ShadowBot 云端，无法读取账号资料"
              : "读不到 ShadowBot 账号资料"
          return { error: errorMessage, signIn: "kept", windows: usageWindows }
        }
        const profile = profileResult.profile
        const usageResult = {
          plan: profile.plan,
          user: profile.name || profile.accountId,
          expiresAt: profile.expiresAt,
          until: profile.expiresAt,
          signIn: "kept",
          windows: usageWindows,
        }
        const quotaFailure = [copilotResult, magicResult].find((result) => !result.ok)
        if (usageWindows.length === 0) {
          usageResult.error = quotaAuthFailed
            ? "ShadowBot 次数接口拒绝了这个 token，读不到使用次数"
            : quotaFailure?.reason === "network"
              ? "连不上 ShadowBot 云端，无法读取使用次数"
              : "读不到 ShadowBot 使用次数"
        }
        return usageResult
      },

      async loader(getAuth) {
        const transport = createTransport({ baseURL: SHADOWBOT_BASE_URL, fetchImpl })
        return {
          baseURL: SHADOWBOT_BASE_URL,
          apiKey: "",
          async fetch(requestInput, init = {}) {
            const pathname = requestPathname(requestInput)
            if (/\/models$/u.test(pathname)) return Response.json(modelList())
            if (!/\/chat\/completions$/u.test(pathname)) {
              return notImplemented(`暂不支持 ${pathname || "该接口"}：本插件提供 /chat/completions 与 /models`)
            }

            let bodyText = init?.body
            if (bodyText == null && requestInput instanceof Request) bodyText = await requestInput.text()
            if (bodyText instanceof Uint8Array) bodyText = new TextDecoder().decode(bodyText)
            let parsedBody = null
            try {
              parsedBody = typeof bodyText === "string" && bodyText.trim() ? JSON.parse(bodyText) : {}
            } catch {
              return jsonError(400, "请求体不是合法 JSON", CODES.invalidRequest)
            }
            if (parsedBody === null || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
              return jsonError(400, "请求体必须是 JSON 对象", CODES.invalidRequest)
            }

            const requestedModelId = String(parsedBody.model || DEFAULT_MODEL_ID)
            const modelId = resolveModelId(requestedModelId) || requestedModelId

            const accountPool = await buildAccountPool(getAuth)
            if (accountPool.length === 0) return signInRequired(SIGN_IN_MESSAGE)

            let lastError
            for (const token of accountPool) {
              try {
                const completion = await transport.chat({
                model: modelId,
                messages: parsedBody.messages,
                input: parsedBody.input,
                  token,
                signal: init?.signal,
                temperature: numericFieldOf(parsedBody.temperature),
                tools: Array.isArray(parsedBody.tools) ? parsedBody.tools : undefined,
                toolChoice: parsedBody.tool_choice,
                maxTokens: maxTokensOf(parsedBody),
                reasoningEffort: reasoningEffortOf(parsedBody),
              })
                if (parsedBody.stream !== true)
                  return Response.json(completionPayload(modelId, completion))
                return new Response(streamPayload(modelId, completion), {
                  headers: {
                    "content-type": "text/event-stream; charset=utf-8",
                    "cache-control": "no-cache",
                  },
                })
              } catch (error) {
                if (error?.name === "AbortError") throw error
                lastError = error
                if (!isSwitchableError(error)) return errorResponse(error)
              }
            }
            return errorResponse(lastError)
          },
        }
      },
    },

    provider: {
      id: PROVIDER,

      async models() {
        return modelsForCatalog()
      },
    },
  }
}

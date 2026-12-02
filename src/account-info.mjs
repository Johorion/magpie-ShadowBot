import { SHADOWBOT_BASE_URL, createTransport } from "./transport.mjs"

export const SHADOWBOT_ACCOUNT_INFO_PATH = "/api/v1/user/info/rich"
export const SHADOWBOT_CHAT_QUOTA_PATH = "/api/v1/ai/chat/config/query"
const ACCOUNT_INFO_TIMEOUT_MS = 15_000

const PLAN_DISPLAY_NAMES = new Map([["Startup Edition", "创业版"]])

function planDisplayName(gradeName) {
  const rawPlanName = String(gradeName ?? "").trim()
  return PLAN_DISPLAY_NAMES.get(rawPlanName) || rawPlanName
}

function textFieldOf(record, fieldName) {
  const fieldValue = record?.[fieldName]
  return typeof fieldValue === "string" ? fieldValue.trim() : ""
}

function payloadCodeOf(record) {
  return Number(record.data?.code ?? record.data?.data?.code)
}

function payloadSucceeded(record) {
  const payloadSuccess = record.data?.success ?? record.data?.data?.success
  const payloadCode = payloadCodeOf(record)
  return payloadSuccess !== false && (!Number.isFinite(payloadCode) || payloadCode === 200)
}

function authFailureOf(record) {
  const payloadCode = payloadCodeOf(record)
  return record.status === 401 || record.status === 403 || payloadCode === 401 || payloadCode === 403
}

function upstreamFailureOf(record) {
  return !record.ok || !payloadSucceeded(record)
}

function failureReasonOf(error) {
  return error?.code === "upstream_unavailable" || error?.code === "upstream_timeout" ? "network" : "upstream"
}

async function requestRecord(apiPath, { fetchImpl, token, signal, timeoutMs, method = "GET", body }) {
  const transport = createTransport({ baseURL: SHADOWBOT_BASE_URL, fetchImpl, requestTimeoutMs: timeoutMs })
  return transport.request(apiPath, { method, token, signal, body })
}

export async function fetchAccountProfile(token, { fetchImpl = fetch, signal, timeoutMs = ACCOUNT_INFO_TIMEOUT_MS } = {}) {
  const accessToken = String(token ?? "").trim()
  if (!accessToken) return { ok: false, reason: "auth" }

  let accountInfoResponse
  try {
    accountInfoResponse = await requestRecord(SHADOWBOT_ACCOUNT_INFO_PATH, {
      fetchImpl,
      token: accessToken,
      signal,
      timeoutMs,
    })
  } catch (error) {
    if (error?.name === "AbortError") throw error
    return { ok: false, reason: failureReasonOf(error), message: String(error?.message || error) }
  }
  if (authFailureOf(accountInfoResponse)) return { ok: false, reason: "auth" }
  if (upstreamFailureOf(accountInfoResponse)) return { ok: false, reason: "upstream" }

  const accountData = accountInfoResponse.data?.data ?? accountInfoResponse.data
  if (!accountData || typeof accountData !== "object") return { ok: false, reason: "upstream" }

  const name = textFieldOf(accountData, "name")
  const uuid = textFieldOf(accountData, "uuid")
  const phone = textFieldOf(accountData, "phone")
  const remainDays = Number(accountData.remainDays)
  return {
    ok: true,
    profile: {
      accountId: name || phone || uuid,
      name,
      uuid,
      phone,
      plan: planDisplayName(accountData.gradeName),
      expiresAt: textFieldOf(accountData, "expiredTime"),
      remainDays: Number.isFinite(remainDays) ? remainDays : 0,
    },
  }
}

export async function verifyShadowBotToken(token, { fetchImpl = fetch, signal, timeoutMs = ACCOUNT_INFO_TIMEOUT_MS } = {}) {
  const profileResult = await fetchAccountProfile(token, { fetchImpl, signal, timeoutMs })
  if (profileResult.ok) return { ok: true }
  if (profileResult.reason === "auth") {
    return { ok: false, retryable: false, message: "这个 token 无效或已过期，请在登录页重新登录后再试" }
  }
  return {
    ok: false,
    retryable: true,
    message: profileResult.reason === "network" ? "连不上 ShadowBot 云端，无法校验 token" : "ShadowBot 账号资料接口暂时不可用，无法校验 token",
  }
}

export async function fetchChatQuota(token, { fetchImpl = fetch, signal, timeoutMs = ACCOUNT_INFO_TIMEOUT_MS, roleCode = "copilot" } = {}) {
  const accessToken = String(token ?? "").trim()
  if (!accessToken) return { ok: false, reason: "auth" }

  let quotaResponse
  try {
    quotaResponse = await requestRecord(SHADOWBOT_CHAT_QUOTA_PATH, {
      fetchImpl,
      token: accessToken,
      signal,
      timeoutMs,
      method: "POST",
      body: { roleCode },
    })
  } catch (error) {
    if (error?.name === "AbortError") throw error
    return { ok: false, reason: failureReasonOf(error), message: String(error?.message || error) }
  }
  if (authFailureOf(quotaResponse)) return { ok: false, reason: "auth" }
  if (upstreamFailureOf(quotaResponse)) return { ok: false, reason: "upstream" }

  const quotaData = quotaResponse.data?.data ?? quotaResponse.data
  if (!quotaData || typeof quotaData !== "object") return { ok: false, reason: "upstream" }
  const rawUsed = Number(quotaData.usedChatTimes)
  const limit = Number(quotaData.chatLimitTimes)
  if (!Number.isFinite(rawUsed) || !Number.isFinite(limit) || limit <= 0) return { ok: false, reason: "upstream" }
  const used = Math.min(Math.max(rawUsed, 0), limit)
  return {
    ok: true,
    quota: {
      used,
      limit,
      available: limit - used,
      refreshAt: textFieldOf(quotaData, "weeklyQuotaRefreshTime"),
    },
  }
}

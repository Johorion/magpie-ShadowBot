import { SHADOWBOT_ACCOUNT_INFO_PATH, SHADOWBOT_CHAT_QUOTA_PATH } from "../src/account-info.mjs"

const ACCOUNT_NAMES = new Map([
  ["fake-browser-token", "Johorion"],
  ["fake-verify-token", "Johorion"],
  ["fake-desktop-token", "Johorion"],
  ["fake-imported-token", "Johorion"],
  ["fake-local-token-3", "Johorion"],
  ["fake-cached-token", "Johorion"],
  ["fake-usage-token", "Johorion"],
  ["fake-quota-token", "Johorion"],
])

export function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

export function completionsPayload(model = "deepseek-v4.1-flash", overrides = {}) {
  return {
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "云端回答", reasoning_content: "推理过程", ...overrides.message },
        finish_reason: overrides.finish_reason || "stop",
      },
    ],
    usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
  }
}

export function responsesPayload(model = "gpt-6-luna", overrides = {}) {
  return {
    model,
    status: "completed",
    output: overrides.output || [
      {
        type: "message",
        role: "assistant",
        content: [
          { type: "output_text", text: "云端" },
          { type: "output_text", text: "回答" },
        ],
      },
    ],
    usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 },
  }
}

function accountInfoResponse(token) {
  const accountName = ACCOUNT_NAMES.get(token)
  if (!accountName) {
    return jsonResponse({ data: null, success: false, code: 401, msg: "未认证" })
  }
  return jsonResponse({
    code: 200,
    success: true,
    data: {
      name: accountName,
      uuid: `uuid-${accountName}`,
      phone: "13800000000",
      gradeName: "Startup Edition",
      expiredTime: "2027-01-01 23:59:59",
      remainDays: 396,
    },
  })
}

export function createCloudFetch({ completion = completionsPayload(), quotaData } = {}) {
  const calls = []
  const fetchImpl = async (requestUrl, requestInit) => {
    calls.push({ requestUrl: String(requestUrl), requestInit })
    if (String(requestUrl).endsWith(SHADOWBOT_ACCOUNT_INFO_PATH)) {
      const authorization = new Headers(requestInit?.headers).get("authorization") || ""
      return accountInfoResponse(authorization.replace(/^Bearer\s+/u, ""))
    }
    if (String(requestUrl).endsWith(SHADOWBOT_CHAT_QUOTA_PATH)) {
      const roleCode = JSON.parse(requestInit?.body || "{}").roleCode
      const defaultQuotaData =
        roleCode === "magic-block"
          ? { usedChatTimes: "60", chatLimitTimes: "100", weeklyQuotaRefreshTime: "2026-12-08 17:55:01" }
          : { usedChatTimes: "20", chatLimitTimes: "300", weeklyQuotaRefreshTime: "2026-12-31 17:55:01" }
      return jsonResponse({ code: 200, success: true, data: quotaData || defaultQuotaData })
    }
    return jsonResponse(completion)
  }
  return { calls, fetchImpl }
}

export function createRecorder(payload, status = 200) {
  const calls = []
  return {
    calls,
    fetchImpl: async (requestUrl, requestInit) => {
      calls.push({ requestUrl: String(requestUrl), requestInit })
      return jsonResponse(payload, status)
    },
  }
}

export async function withoutTokenEnvironment(runTest) {
  const originalToken = process.env.SHADOWBOT_ACCESS_TOKEN
  delete process.env.SHADOWBOT_ACCESS_TOKEN
  try {
    return await runTest()
  } finally {
    if (originalToken === undefined) delete process.env.SHADOWBOT_ACCESS_TOKEN
    else process.env.SHADOWBOT_ACCESS_TOKEN = originalToken
  }
}

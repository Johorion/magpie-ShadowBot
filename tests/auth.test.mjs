import assert from "node:assert/strict"
import test from "node:test"

import { ShadowBotPlugin } from "../index.mjs"
import {
  SHADOWBOT_ACCOUNT_INFO_PATH,
  SHADOWBOT_CHAT_QUOTA_PATH,
} from "../src/account-info.mjs"
import { SHADOWBOT_CONSOLE_LOGIN_URL } from "../src/browser-login.mjs"
import { SHADOWBOT_TOKEN_ENV } from "../src/credential.mjs"
import {
  SHADOWBOT_BASE_URL,
  SHADOWBOT_CHAT_COMPLETIONS_PATH,
  SHADOWBOT_CHAT_RESPONSES_PATH,
  SHADOWBOT_NATIVE_CHAT_PATH,
} from "../src/transport.mjs"

import {
  completionsPayload,
  createCloudFetch,
  createRecorder,
  jsonResponse,
  responsesPayload,
  withoutTokenEnvironment,
} from "./support.mjs"

const OFFLINE_LOCAL_IMPORT = { fetchImpl: null, levelDbDirectories: [], logDirectories: [] }

const hooks = await ShadowBotPlugin({}, { localImportOptions: OFFLINE_LOCAL_IMPORT })

test("入口只导出一个函数", async () => {
  const pluginModule = await import("../index.mjs")
  const exportedFunctions = Object.entries(pluginModule).filter(([, exportedValue]) => typeof exportedValue === "function")
  assert.deepEqual(
    exportedFunctions.map(([exportName]) => exportName),
    ["ShadowBotPlugin"],
  )
})

test("config 注册云端 provider 与静态模型表，补齐默认值且不覆盖用户配置", async () => {
  const providerConfig = {}
  await hooks.config(providerConfig)
  const providerDeclaration = providerConfig.provider.shadowbot
  assert.equal(providerDeclaration.name, "影刀 ShadowBot")
  assert.equal(providerDeclaration.npm, "@ai-sdk/openai-compatible")
  assert.equal(providerDeclaration.api, SHADOWBOT_BASE_URL)
  assert.equal(Object.keys(providerDeclaration.models).length, 6)
  for (const modelRecord of Object.values(providerDeclaration.models)) {
    assert.equal(modelRecord.api.url, SHADOWBOT_BASE_URL)
    assert.equal(modelRecord.tool_call, modelRecord.toolcall)
  }

  const customConfig = {
    provider: {
      shadowbot: {
        name: "自定义",
        models: {
          custom: { id: "custom", name: "自定义模型" },
          "deepseek-v4.1-flash": { name: "我的模型", limit: { context: 1234 } },
        },
      },
    },
  }
  await hooks.config(customConfig)
  const mergedProvider = customConfig.provider.shadowbot
  assert.equal(mergedProvider.name, "自定义")
  assert.equal(mergedProvider.npm, "@ai-sdk/openai-compatible")
  assert.equal(mergedProvider.models.custom.name, "自定义模型")
  assert.equal(mergedProvider.models["deepseek-v4.1-flash"].name, "我的模型")
  assert.equal(mergedProvider.models["deepseek-v4.1-flash"].limit.context, 1234)
  assert.equal(mergedProvider.models["deepseek-v4.1-flash"].limit.output, 384_000)
  assert.equal(Object.keys(mergedProvider.models).length, 7)

  const legacyConfig = {
    provider: {
      shadowbot: {
        models: [{ name: "数组模型", limit: { context: 99 } }],
      },
    },
  }
  await hooks.config(legacyConfig)
  assert.equal(legacyConfig.provider.shadowbot.models["deepseek-v4.1-flash"].name, "数组模型")
  assert.equal(legacyConfig.provider.shadowbot.models["deepseek-v4.1-flash"].limit.context, 99)
  assert.equal(legacyConfig.provider.shadowbot.models["deepseek-v4.1-flash"].limit.output, 384_000)
  assert.equal(Object.keys(legacyConfig.provider.shadowbot.models).length, 6)
})

test("auth 提供浏览器登录与从本机导入两个 oauth 入口，图标与并发来自 package.json", () => {
  assert.equal(hooks.auth.provider, "shadowbot")
  assert.match(hooks.auth.icon, /^data:image\/png;base64,/u)
  assert.equal(hooks.auth.maxConcurrency, 5)
  assert.deepEqual(
    hooks.auth.methods.map((methodEntry) => methodEntry.type),
    ["oauth", "oauth"],
  )
  assert.equal(hooks.auth.methods.length, 2)
  assert.equal(hooks.auth.methods[0].label, "浏览器登录")
  assert.equal(typeof hooks.auth.methods[0].authorize, "function")
  assert.equal(hooks.auth.methods[1].label, "从本机导入")
  assert.equal(typeof hooks.auth.methods[1].authorize, "function")
  assert.equal(typeof hooks.auth.import, "function")
  assert.equal(typeof hooks.auth.usage, "function")
})

test("浏览器登录返回 oauth 描述，回调把带账号名的结果交给宿主", async () => {
  const receivedOptions = []
  const cloudFetch = createCloudFetch()
  const browserHooks = await ShadowBotPlugin({}, {
    fetchImpl: cloudFetch.fetchImpl,
    browserLoginImpl: async (loginOptions) => {
      receivedOptions.push(loginOptions)
      assert.equal(typeof loginOptions.verifyToken, "function")
      return { type: "success", access: "fake-browser-token" }
    },
  })

  const loginDescriptor = await browserHooks.auth.methods[0].authorize()
  assert.equal(loginDescriptor.url, SHADOWBOT_CONSOLE_LOGIN_URL)
  assert.equal(loginDescriptor.method, "auto")
  assert.equal(loginDescriptor.opened, true)
  assert.match(loginDescriptor.instructions, /登录/u)
  assert.equal(typeof loginDescriptor.close, "function")
  assert.equal(typeof loginDescriptor.callback, "function")

  const loginResult = await loginDescriptor.callback()
  assert.equal(loginResult.type, "success")
  assert.equal(loginResult.access, "fake-browser-token")
  assert.equal(loginResult.expires, 0)
  assert.equal(loginResult.accountId, "Johorion")
  assert.equal(loginResult.metadata.plan, "创业版")
  assert.equal(loginResult.metadata.expiresAt, "2027-01-01 23:59:59")
  assert.equal(loginResult.metadata.remainDays, 396)
  assert.equal(receivedOptions.length, 1)
  assert.equal(Object.hasOwn(loginResult, "key"), false)
})

test("浏览器登录查不到账号资料时回退 ShadowBot，不伪造账号名", async () => {
  const browserHooks = await ShadowBotPlugin({}, {
    fetchImpl: async () => {
      throw new TypeError("connect ECONNREFUSED")
    },
    browserLoginImpl: async () => ({ type: "success", access: "fake-unknown-token" }),
  })
  const loginDescriptor = await browserHooks.auth.methods[0].authorize()
  const loginResult = await loginDescriptor.callback()
  assert.equal(loginResult.type, "success")
  assert.equal(loginResult.accountId, "ShadowBot")
  assert.equal(loginResult.metadata.plan, "")
})

test("浏览器登录时账号资料返回 401 则失败，不写入失效 token", async () => {
  const browserHooks = await ShadowBotPlugin({}, {
    fetchImpl: async () => jsonResponse({ data: null, success: false, code: 401, msg: "未认证" }),
    browserLoginImpl: async () => ({ type: "success", access: "expired-token" }),
  })
  const loginDescriptor = await browserHooks.auth.methods[0].authorize()
  const loginResult = await loginDescriptor.callback()
  assert.equal(loginResult.type, "failed")
  assert.match(loginResult.error, /登录态已失效/u)
})

test("浏览器登录用账号资料接口校验 token，不消耗聊天次数", async () => {
  const cloudFetch = createCloudFetch()
  let verificationResult = null
  const browserHooks = await ShadowBotPlugin({}, {
    fetchImpl: cloudFetch.fetchImpl,
    browserLoginImpl: async ({ verifyToken }) => {
      verificationResult = await verifyToken("fake-verify-token", { signal: new AbortController().signal })
      return { type: "success", access: "fake-verify-token" }
    },
  })

  const loginDescriptor = await browserHooks.auth.methods[0].authorize()
  await loginDescriptor.callback()

  assert.deepEqual(verificationResult, { ok: true })
  assert.equal(cloudFetch.calls[0].requestUrl, `${SHADOWBOT_BASE_URL}${SHADOWBOT_ACCOUNT_INFO_PATH}`)
  assert.equal(
    cloudFetch.calls.some((recordedCall) => recordedCall.requestUrl.includes(SHADOWBOT_CHAT_COMPLETIONS_PATH)),
    false,
  )
})

test("浏览器登录失败时回调返回结构化失败，不伪造成功", async () => {
  const browserHooks = await ShadowBotPlugin({}, {
    browserLoginImpl: async () => ({ type: "failed", error: "没有找到 Chromium 内核浏览器" }),
  })
  const loginDescriptor = await browserHooks.auth.methods[0].authorize()
  const loginResult = await loginDescriptor.callback()
  assert.equal(loginResult.type, "failed")
  assert.match(loginResult.error, /没有找到 Chromium 内核浏览器/u)
})

test("从本机导入：桌面端已登录时返回账号名、套餐，且不暴露原始 token 列表", async () => {
  const localHooks = await ShadowBotPlugin({}, {
    fetchImpl: createCloudFetch().fetchImpl,
    localImportImpl: async () => ({
      ok: true,
      credentials: [
        { token: "fake-desktop-token", label: "测试账号", source: "desktop" },
        { token: "fake-cached-token", label: "本机缓存", source: "leveldb" },
      ],
    }),
  })
  const importFlow = await localHooks.auth.methods[1].authorize()
  assert.equal(importFlow.opened, true)
  assert.equal(typeof importFlow.callback, "function")
  const importResult = await importFlow.callback()
  assert.equal(importResult.type, "success")
  assert.equal(importResult.access, "fake-desktop-token")
  assert.equal(importResult.expires, 0)
  assert.equal(importResult.accountId, "Johorion")
  assert.equal(importResult.metadata.source, "desktop")
  assert.equal(importResult.metadata.plan, "创业版")
  assert.equal(Object.hasOwn(importResult, "accounts"), false)
  assert.equal(Object.hasOwn(importResult, "key"), false)
})

test("从本机导入：接口连不上时提示网络问题，不误报登录态过期", async () => {
  const localHooks = await ShadowBotPlugin({}, {
    fetchImpl: async () => {
      throw new TypeError("connect ECONNREFUSED")
    },
    localImportImpl: async () => ({
      ok: true,
      credentials: [{ token: "fake-desktop-token", label: "测试账号", source: "desktop" }],
    }),
  })
  const importFlow = await localHooks.auth.methods[1].authorize()
  const importResult = await importFlow.callback()
  assert.equal(importResult.type, "failed")
  assert.match(importResult.error, /连不上 ShadowBot 云端/u)
})

test("从本机导入：没有凭据时直接返回本机导入提示", async () => {
  const localHooks = await ShadowBotPlugin({}, {
    localImportImpl: async () => ({ ok: false, error: "先启动并登录 ShadowBot 桌面端，再点「从本机导入」", credentials: [] }),
  })
  const importFlow = await localHooks.auth.methods[1].authorize()
  const importResult = await importFlow.callback()
  assert.equal(importResult.type, "failed")
  assert.match(importResult.error, /先启动并登录 ShadowBot/u)
})

test("从本机导入：实现抛异常时也返回结构化失败", async () => {
  const localHooks = await ShadowBotPlugin({}, {
    localImportImpl: async () => {
      throw new Error("读取本机登录态失败")
    },
  })
  const importFlow = await localHooks.auth.methods[1].authorize()
  const importResult = await importFlow.callback()
  assert.equal(importResult.type, "failed")
  assert.match(importResult.error, /读取本机登录态失败/u)
})

test("auth.import 合并本机账号，按 token 去重，过滤无效 token", async () => {
  const localHooks = await ShadowBotPlugin({}, {
    fetchImpl: createCloudFetch().fetchImpl,
    localImportImpl: async () => ({
      ok: true,
      credentials: [
        { token: "fake-imported-token", label: "本机账号", source: "desktop" },
        { token: "fake-local-token-3", label: "本机缓存", source: "leveldb" },
        { token: "fake-invalid-local", label: "过期缓存", source: "leveldb" },
      ],
    }),
  })
  const importResults = await localHooks.auth.import()
  assert.deepEqual(importResults.map((importResult) => importResult.type), ["success", "success"])
  assert.deepEqual(importResults.map((importResult) => importResult.access), [
    "fake-imported-token",
    "fake-local-token-3",
  ])
  assert.equal(importResults[0].accountId, "Johorion")
  assert.equal(importResults[1].accountId, "Johorion")
  assert.equal(importResults[1].metadata.plan, "创业版")
})

test("auth.import 没有任何来源时返回失败与提示，而不是空成功", async () => {
  const importResults = await hooks.auth.import()
  assert.equal(importResults.length, 1)
  assert.equal(importResults[0].type, "failed")
  assert.match(importResults[0].error, /先启动并登录 ShadowBot/u)
})

test("auth.import 取消时返回结构化取消，并把 signal 传给本机导入", async () => {
  let receivedSignal = null
  const importController = new AbortController()
  const cancelledHooks = await ShadowBotPlugin({}, {
    localImportImpl: async (importOptions) => {
      receivedSignal = importOptions.signal
      importController.abort()
      return { ok: true, credentials: [{ token: "fake-imported-token", label: "本机账号", source: "leveldb" }] }
    },
  })
  const importResults = await cancelledHooks.auth.import("", { signal: importController.signal })
  assert.deepEqual(importResults, [{ type: "failed", error: "已取消" }])
  assert.equal(receivedSignal, importController.signal)

  const preAbortedController = new AbortController()
  preAbortedController.abort()
  let localImportCount = 0
  const preAbortedHooks = await ShadowBotPlugin({}, {
    localImportImpl: async () => {
      localImportCount += 1
      return { ok: true, credentials: [] }
    },
  })
  assert.deepEqual(await preAbortedHooks.auth.import("", { signal: preAbortedController.signal }), [
    { type: "failed", error: "已取消" },
  ])
  assert.equal(localImportCount, 0)
})

test("auth.methods 不再提供 api 类型与环境变量登录", () => {
  assert.equal(hooks.auth.methods.some((methodEntry) => methodEntry.type === "api"), false)
  assert.equal(
    hooks.auth.methods.some((methodEntry) => String(methodEntry.label || "").includes(SHADOWBOT_TOKEN_ENV)),
    false,
  )
})

test("usage 用同一个 token 查账号资料与两套 AI 次数", async () => {
  const cloudFetch = createCloudFetch()
  const usageHooks = await ShadowBotPlugin({}, { fetchImpl: cloudFetch.fetchImpl })
  const usageResult = await usageHooks.auth.usage(async () => ({ access: "fake-usage-token" }))
  assert.equal(usageResult.user, "Johorion")
  assert.equal(usageResult.plan, "创业版")
  assert.equal(usageResult.until, "2027-01-01 23:59:59")
  assert.equal(Object.hasOwn(usageResult, "renew"), false)
  assert.equal(usageResult.signIn, "kept")
  assert.deepEqual(usageResult.windows, [
    { name: "AI对话次数", used: 6.67, amount: 20, limit: 300, unit: "次", display: "剩余 280 次 · 12-31 17:55 刷新" },
    { name: "影刀指令次数", used: 60, amount: 60, limit: 100, unit: "次", display: "剩余 40 次 · 12-08 17:55 刷新" },
  ])

  const requestUrls = cloudFetch.calls.map((recordedCall) => recordedCall.requestUrl)
  assert.equal(requestUrls.length, 3)
  assert.ok(requestUrls.some((requestUrl) => requestUrl.endsWith(SHADOWBOT_ACCOUNT_INFO_PATH)))
  assert.ok(requestUrls.some((requestUrl) => requestUrl.endsWith(SHADOWBOT_CHAT_QUOTA_PATH)))
  for (const recordedCall of cloudFetch.calls) {
    assert.equal(recordedCall.requestInit.headers.get("authorization"), "Bearer fake-usage-token")
  }
  const quotaBodies = cloudFetch.calls
    .filter((recordedCall) => recordedCall.requestUrl.endsWith(SHADOWBOT_CHAT_QUOTA_PATH))
    .map((recordedCall) => JSON.parse(recordedCall.requestInit.body))
  assert.deepEqual(quotaBodies, [{ roleCode: "copilot" }, { roleCode: "magic-block" }])
})

test("usage 把超限与负数次数夹到合法范围", async () => {
  const fetchImpl = async (requestUrl, requestInit) => {
    if (String(requestUrl).endsWith(SHADOWBOT_ACCOUNT_INFO_PATH)) {
      return jsonResponse({
        code: 200,
        success: true,
        data: { name: "Johorion", gradeName: "Startup Edition", expiredTime: "2027-01-01 23:59:59", remainDays: 10 },
      })
    }
    const roleCode = JSON.parse(requestInit?.body || "{}").roleCode
    return jsonResponse({
      code: 200,
      success: true,
      data:
        roleCode === "magic-block"
          ? { usedChatTimes: "-5", chatLimitTimes: "100", weeklyQuotaRefreshTime: "" }
          : { usedChatTimes: "350", chatLimitTimes: "300", weeklyQuotaRefreshTime: "" },
    })
  }
  const usageHooks = await ShadowBotPlugin({}, { fetchImpl })
  const usageResult = await usageHooks.auth.usage(async () => ({ access: "fake-quota-token" }))
  assert.deepEqual(usageResult.windows, [
    { name: "AI对话次数", used: 100, amount: 300, limit: 300, unit: "次", display: "剩余 0 次" },
    { name: "影刀指令次数", used: 0, amount: 0, limit: 100, unit: "次", display: "剩余 100 次" },
  ])
})

test("usage 兼容次数接口直接返回 data 对象", async () => {
  const fetchImpl = async (requestUrl) => {
    if (String(requestUrl).endsWith(SHADOWBOT_ACCOUNT_INFO_PATH)) {
      return jsonResponse({
        code: 200,
        success: true,
        data: { name: "Johorion", gradeName: "Startup Edition", expiredTime: "2027-01-01 23:59:59", remainDays: 10 },
      })
    }
    return jsonResponse({ usedChatTimes: "10", chatLimitTimes: "100", weeklyQuotaRefreshTime: "" })
  }
  const usageHooks = await ShadowBotPlugin({}, { fetchImpl })
  const usageResult = await usageHooks.auth.usage(async () => ({ access: "fake-quota-token" }))
  assert.deepEqual(usageResult.windows, [
    { name: "AI对话次数", used: 10, amount: 10, limit: 100, unit: "次", display: "剩余 90 次" },
    { name: "影刀指令次数", used: 10, amount: 10, limit: 100, unit: "次", display: "剩余 90 次" },
  ])
})

test("usage 在 401 时返回 signIn expired，网络错误保留 kept", async () => {
  const unauthorizedHooks = await ShadowBotPlugin({}, {
    fetchImpl: async () => jsonResponse({ data: null, success: false, code: 401, msg: "未认证" }),
  })
  const unauthorizedUsage = await unauthorizedHooks.auth.usage(async () => ({ access: "expired-token" }))
  assert.equal(unauthorizedUsage.signIn, "expired")
  assert.match(unauthorizedUsage.error, /重新登录/u)

  const offlineHooks = await ShadowBotPlugin({}, {
    fetchImpl: async () => {
      throw new TypeError("connect ECONNREFUSED")
    },
  })
  const offlineUsage = await offlineHooks.auth.usage(async () => ({ access: "fake-usage-token" }))
  assert.equal(offlineUsage.signIn, "kept")
  assert.match(offlineUsage.error, /连不上 ShadowBot 云端/u)
})

test("usage 只在账号资料接口 401 时判过期，次数接口 401 不强制重新登录", async () => {
  const accountProfileResponse = () =>
    jsonResponse({
      code: 200,
      success: true,
      data: { name: "Johorion", gradeName: "Startup Edition", expiredTime: "2027-01-01 23:59:59", remainDays: 10 },
    })
  const fetchWithFailingQuotas = (failingRoleCodes) => async (requestUrl, requestInit) => {
    if (String(requestUrl).endsWith(SHADOWBOT_ACCOUNT_INFO_PATH)) return accountProfileResponse()
    const roleCode = JSON.parse(requestInit?.body || "{}").roleCode
    if (failingRoleCodes.includes(roleCode)) return jsonResponse({ data: null, success: false, code: 401, msg: "未认证" })
    return jsonResponse({ code: 200, success: true, data: { usedChatTimes: "20", chatLimitTimes: "300", weeklyQuotaRefreshTime: "" } })
  }

  const bothQuotaHooks = await ShadowBotPlugin({}, { fetchImpl: fetchWithFailingQuotas(["copilot", "magic-block"]) })
  const bothQuotaUsage = await bothQuotaHooks.auth.usage(async () => ({ access: "fake-quota-token" }))
  assert.equal(bothQuotaUsage.signIn, "kept")
  assert.equal(bothQuotaUsage.user, "Johorion")
  assert.deepEqual(bothQuotaUsage.windows, [])
  assert.match(bothQuotaUsage.error, /读不到使用次数/u)

  const partialHooks = await ShadowBotPlugin({}, { fetchImpl: fetchWithFailingQuotas(["magic-block"]) })
  const partialUsage = await partialHooks.auth.usage(async () => ({ access: "fake-quota-token" }))
  assert.equal(partialUsage.signIn, "kept")
  assert.equal(partialUsage.windows.length, 1)
  assert.equal(partialUsage.windows[0].name, "AI对话次数")
  assert.equal(Object.hasOwn(partialUsage, "error"), false)
})

test("usage 读不到账号资料时返回 error，不让宿主崩溃", async () => {
  await withoutTokenEnvironment(async () => {
    const usageHooks = await ShadowBotPlugin({}, { fetchImpl: createCloudFetch().fetchImpl })
    const missingUsage = await usageHooks.auth.usage(async () => undefined)
    assert.match(missingUsage.error, /SHADOWBOT_ACCESS_TOKEN/u)
    assert.deepEqual(missingUsage.windows, [])
  })
})

test("loader 仍把 SHADOWBOT_ACCESS_TOKEN 当兜底凭据", async () => {
  await withoutTokenEnvironment(async () => {
    process.env[SHADOWBOT_TOKEN_ENV] = "env-token-value"
    const cloudFetch = createCloudFetch()
    const envHooks = await ShadowBotPlugin({}, { fetchImpl: cloudFetch.fetchImpl })
    const loader = await envHooks.auth.loader(async () => undefined)
    const response = await loader.fetch("https://placeholder.invalid/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "你好" }] }),
    })
    assert.equal(response.status, 200)
    assert.equal(cloudFetch.calls[0].requestInit.headers.get("authorization"), "Bearer env-token-value")
  })
})

test("loader 的 /models 不需要 token，直接返回静态目录", async () => {
  const loader = await hooks.auth.loader(async () => undefined)
  const response = await loader.fetch("https://placeholder.invalid/v1/models", { method: "GET" })
  assert.equal(response.status, 200)
  const responseBody = await response.json()
  assert.equal(responseBody.object, "list")
  assert.equal(responseBody.data.length, 6)
  assert.ok(responseBody.data.some((modelRecord) => modelRecord.id === "gpt-6.1-sol"))
})

test("没有 token 时 loader 返回 401 sign_in_required，且不发网络请求", async () => {
  await withoutTokenEnvironment(async () => {
    let requestCount = 0
    const guardedFetch = async () => {
      requestCount += 1
      throw new Error("不应联网")
    }
    const guardedHooks = await ShadowBotPlugin({}, { fetchImpl: guardedFetch })
    const loader = await guardedHooks.auth.loader(async () => undefined)
    assert.equal(loader.baseURL, SHADOWBOT_BASE_URL)

    const response = await loader.fetch("https://placeholder.invalid/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "你好" }] }),
    })
    assert.equal(response.status, 401)
    const responseBody = await response.json()
    assert.equal(responseBody.error.code, "sign_in_required")
    assert.match(responseBody.error.message, /SHADOWBOT_ACCESS_TOKEN/u)
    assert.match(responseBody.error.message, /浏览器登录/u)
    assert.equal(requestCount, 0)
  })
})

test("loader 透传 temperature、tools、tool_choice、max_tokens、reasoning_effort 并解析 tool_calls", async () => {
  const recorder = createRecorder(
    completionsPayload("deepseek-v4.1-flash", {
      message: {
        content: "",
        tool_calls: [
          {
            id: "call-1",
            type: "function",
            function: { name: "get_weather", arguments: "{\"city\":\"北京\"}" },
          },
        ],
      },
      finish_reason: "tool_calls",
    }),
  )
  const cloudHooks = await ShadowBotPlugin({}, { fetchImpl: recorder.fetchImpl })
  const loader = await cloudHooks.auth.loader(async () => ({ access: "token-value" }))
  const tools = [
    {
      type: "function",
      function: {
        name: "get_weather",
        description: "查询天气",
        parameters: { type: "object", properties: { city: { type: "string" } } },
      },
    },
  ]

  const response = await loader.fetch("https://placeholder.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: "deepseek-v4.1-flash",
      messages: [{ role: "user", content: "北京天气" }],
      temperature: 0.2,
      max_tokens: 64,
      reasoning_effort: "low",
      tools,
      tool_choice: "auto",
    }),
  })

  assert.equal(response.status, 200)
  const cloudBody = JSON.parse(recorder.calls[0].requestInit.body)
  assert.equal(cloudBody.temperature, 0.2)
  assert.equal(cloudBody.max_tokens, 64)
  assert.equal(cloudBody.reasoning_effort, "low")
  assert.equal(cloudBody.tool_choice, "auto")
  assert.deepEqual(cloudBody.tools, tools)

  const camelCaseResponse = await loader.fetch("https://placeholder.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: "deepseek-v4.1-flash",
      messages: [{ role: "user", content: "北京天气" }],
      reasoningEffort: "high",
    }),
  })
  assert.equal(camelCaseResponse.status, 200)
  assert.equal(JSON.parse(recorder.calls[1].requestInit.body).reasoning_effort, "high")

  const responseBody = await response.json()
  assert.equal(responseBody.choices[0].finish_reason, "tool_calls")
  assert.equal(responseBody.choices[0].message.content, "")
  assert.deepEqual(responseBody.choices[0].message.tool_calls, [
    {
      id: "call-1",
      type: "function",
      function: { name: "get_weather", arguments: "{\"city\":\"北京\"}" },
    },
  ])
})

test("gpt 模型把 chat 形状的 tools 转成 responses 形状，并解析 function_call", async () => {
  const recorder = createRecorder(
    responsesPayload("gpt-6-luna", {
      output: [
        {
          type: "function_call",
          name: "get_weather",
          arguments: "{\"city\":\"北京\"}",
          call_id: "call-9",
        },
      ],
    }),
  )
  const cloudHooks = await ShadowBotPlugin({}, { fetchImpl: recorder.fetchImpl })
  const loader = await cloudHooks.auth.loader(async () => ({ access: "token-value" }))
  const parameters = { type: "object", properties: { city: { type: "string" } }, required: ["city"] }

  const response = await loader.fetch("https://placeholder.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: "gpt-6-luna",
      messages: [{ role: "user", content: "北京天气" }],
      tools: [{ type: "function", function: { name: "get_weather", description: "查询天气", parameters } }],
      tool_choice: { type: "function", function: { name: "get_weather" } },
    }),
  })

  assert.equal(response.status, 200)
  const cloudBody = JSON.parse(recorder.calls[0].requestInit.body)
  assert.deepEqual(cloudBody.tools, [
    { type: "function", name: "get_weather", description: "查询天气", parameters },
  ])
  assert.deepEqual(cloudBody.tool_choice, { type: "function", name: "get_weather" })
  assert.equal(recorder.calls[0].requestUrl, `${SHADOWBOT_BASE_URL}${SHADOWBOT_CHAT_RESPONSES_PATH}`)

  const responseBody = await response.json()
  assert.equal(responseBody.choices[0].finish_reason, "tool_calls")
  assert.deepEqual(responseBody.choices[0].message.tool_calls, [
    {
      id: "call-9",
      type: "function",
      function: { name: "get_weather", arguments: "{\"city\":\"北京\"}" },
    },
  ])
})

test("native 模型只发送 user、recordList、roleCode，并解析真实响应形状", async () => {
  const recorder = createRecorder({
    code: 200,
    success: true,
    data: {
      model: "deepseek-v4.1-flash-1017",
      choices: [
        {
          finish_reason: "stop",
          index: 0,
          message: { role: "assistant", content: "OK", reasoning_content: "思考" },
        },
      ],
    },
  })
  const cloudHooks = await ShadowBotPlugin({}, { fetchImpl: recorder.fetchImpl })
  const loader = await cloudHooks.auth.loader(async () => ({ access: "token-value" }))

  const response = await loader.fetch("https://placeholder.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: "deepseek-v4.1-flash-1017",
      messages: [
        { role: "system", content: "你是助手" },
        { role: "user", content: "只回复OK" },
      ],
      temperature: 0.7,
      max_tokens: 32,
      reasoning_effort: "high",
      tools: [{ type: "function", function: { name: "ignored" } }],
    }),
  })

  assert.equal(response.status, 200)
  assert.equal(recorder.calls[0].requestUrl, `${SHADOWBOT_BASE_URL}${SHADOWBOT_NATIVE_CHAT_PATH}`)
  const cloudBody = JSON.parse(recorder.calls[0].requestInit.body)
  assert.deepEqual(Object.keys(cloudBody).sort(), ["recordList", "roleCode", "user"])
  assert.deepEqual(cloudBody.recordList, [])
  assert.equal(cloudBody.roleCode, "copilot")
  assert.match(cloudBody.user, /\[系统\]/u)
  assert.match(cloudBody.user, /只回复OK/u)

  const responseBody = await response.json()
  assert.equal(responseBody.choices[0].message.content, "OK")
  assert.equal(responseBody.choices[0].message.reasoning_content, "思考")
})

test("影刀指令助手使用 magic-block", async () => {
  const recorder = createRecorder({
    code: 200,
    success: true,
    data: { choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] },
  })
  const cloudHooks = await ShadowBotPlugin({}, { fetchImpl: recorder.fetchImpl })
  const loader = await cloudHooks.auth.loader(async () => ({ access: "token-value" }))
  const response = await loader.fetch("https://placeholder.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: "deepseek-v4.1-flash-1017-magic",
      messages: [{ role: "user", content: "你好" }],
    }),
  })
  assert.equal(response.status, 200)
  assert.equal(JSON.parse(recorder.calls[0].requestInit.body).roleCode, "magic-block")
})

test("JSON null 与数组请求体返回 400 invalid_request", async () => {
  const recorder = createRecorder(completionsPayload())
  const cloudHooks = await ShadowBotPlugin({}, { fetchImpl: recorder.fetchImpl })
  const loader = await cloudHooks.auth.loader(async () => ({ access: "token-value" }))
  for (const bodyText of ["null", "[]", "true", "\"text\""]) {
    const response = await loader.fetch("https://placeholder.invalid/v1/chat/completions", {
      method: "POST",
      body: bodyText,
    })
    assert.equal(response.status, 400)
    const responseBody = await response.json()
    assert.equal(responseBody.error.code, "invalid_request")
  }
  assert.equal(recorder.calls.length, 0)
})

test("上游 HTTP 400 原样透传状态与正文", async () => {
  const payload = { detail: "Failed to read request" }
  const recorder = createRecorder(payload, 400)
  const cloudHooks = await ShadowBotPlugin({}, { fetchImpl: recorder.fetchImpl })
  const loader = await cloudHooks.auth.loader(async () => ({ access: "token-value" }))
  const response = await loader.fetch("https://placeholder.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "你好" }] }),
  })
  assert.equal(response.status, 400)
  assert.equal(response.headers.get("content-type"), "application/json")
  assert.deepEqual(await response.json(), payload)
})

test("上游 HTTP 429 原样透传 429、正文与 Retry-After", async () => {
  const recorder = createRecorder({ msg: "限流" }, 429)
  recorder.fetchImpl = async (requestUrl, requestInit) => {
    recorder.calls.push({ requestUrl: String(requestUrl), requestInit })
    return jsonResponse({ msg: "限流" }, 429, { "retry-after": "7" })
  }
  const cloudHooks = await ShadowBotPlugin({}, { fetchImpl: recorder.fetchImpl })
  const loader = await cloudHooks.auth.loader(async () => ({ access: "token-value" }))
  const response = await loader.fetch("https://placeholder.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "你好" }] }),
  })
  assert.equal(response.status, 429)
  assert.equal(response.headers.get("retry-after"), "7")
  assert.deepEqual(await response.json(), { msg: "限流" })
})

test("请求被取消时 loader 重新抛出 AbortError", async () => {
  const abortError = Object.assign(new Error("aborted"), { name: "AbortError" })
  const cloudHooks = await ShadowBotPlugin({}, {
    fetchImpl: async () => {
      throw abortError
    },
  })
  const loader = await cloudHooks.auth.loader(async () => ({ access: "token-value" }))
  await assert.rejects(
    () =>
      loader.fetch("https://placeholder.invalid/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "你好" }] }),
      }),
    (error) => error.name === "AbortError",
  )
})

test("未知模型交给上游判定，未知路径返回 501", async () => {
  const recorder = createRecorder({ error: { message: "无效模型id" } }, 400)
  const cloudHooks = await ShadowBotPlugin({}, { fetchImpl: recorder.fetchImpl })
  const loader = await cloudHooks.auth.loader(async () => ({ access: "token-value" }))

  const unknownModelResponse = await loader.fetch("https://placeholder.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "no-such-model", messages: [{ role: "user", content: "你好" }] }),
  })
  assert.equal(recorder.calls.length, 1)
  assert.equal(JSON.parse(recorder.calls[0].requestInit.body).model, "no-such-model")
  assert.equal(unknownModelResponse.status, 400)
  assert.deepEqual(await unknownModelResponse.json(), { error: { message: "无效模型id" } })

  const unknownPathResponse = await loader.fetch("https://placeholder.invalid/v1/other", { method: "GET" })
  assert.equal(unknownPathResponse.status, 501)
  const unknownPathBody = await unknownPathResponse.json()
  assert.equal(unknownPathBody.error.code, "not_implemented")
})

test("带括号的显示名与中文模型名也能落到正确的云端模型", async () => {
  const recorder = createRecorder(completionsPayload("deepseek-v4.1-flash-1017"))
  const cloudHooks = await ShadowBotPlugin({}, { fetchImpl: recorder.fetchImpl })
  const loader = await cloudHooks.auth.loader(async () => ({ access: "token-value" }))

  for (const requestedModel of [
    "DeepSeek V4.1 Flash 1017（经典）",
    "deepseek-v4.1-flash-1017（经典）",
    "shadowbot/DeepSeek V4.1 Flash 1017（经典）",
  ]) {
    recorder.calls.length = 0
    const response = await loader.fetch("https://placeholder.invalid/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: requestedModel, messages: [{ role: "user", content: "你好" }] }),
    })
    assert.equal(response.status, 200, requestedModel)
    assert.equal(recorder.calls.length, 1, requestedModel)
    assert.match(recorder.calls[0].requestUrl, /\/api\/v1\/ai\/chat$/u, requestedModel)
    const requestBody = JSON.parse(recorder.calls[0].requestInit.body)
    assert.equal(requestBody.roleCode, "copilot", requestedModel)
    assert.equal(Object.hasOwn(requestBody, "model"), false, requestedModel)
  }

  recorder.calls.length = 0
  const magicResponse = await loader.fetch("https://placeholder.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "影刀指令助手（100 次额度）", messages: [{ role: "user", content: "你好" }] }),
  })
  assert.equal(magicResponse.status, 200)
  assert.equal(JSON.parse(recorder.calls[0].requestInit.body).roleCode, "magic-block")
})

test("models 接口只返回可用的 id，不带显示名", async () => {
  const cloudHooks = await ShadowBotPlugin({}, { fetchImpl: createRecorder(completionsPayload()).fetchImpl })
  const loader = await cloudHooks.auth.loader(async () => ({ access: "token-value" }))
  const response = await loader.fetch("https://placeholder.invalid/v1/models", { method: "GET" })
  const payload = await response.json()
  assert.deepEqual(
    payload.data.map((modelEntry) => modelEntry.id),
    ["deepseek-v4.1-flash", "glm-5.3-flash", "gpt-6-luna", "gpt-6.1-sol", "deepseek-v4.1-flash-1017", "deepseek-v4.1-flash-1017-magic"],
  )
  for (const modelEntry of payload.data) {
    assert.equal(modelEntry.owned_by, "影刀 ShadowBot")
    assert.equal(modelEntry.object, "model")
  }
})

test("云端 HTTP 401 原样透传正文，登录失效证据时带 expired 头", async () => {
  const httpPayload = { error: { message: "token 已过期" } }
  const httpUnauthorized = createRecorder(httpPayload, 401)
  const httpHooks = await ShadowBotPlugin({}, { fetchImpl: httpUnauthorized.fetchImpl })
  const httpLoader = await httpHooks.auth.loader(async () => ({ access: "expired-token" }))
  const httpResponse = await httpLoader.fetch("https://placeholder.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "你好" }] }),
  })
  assert.equal(httpResponse.status, 401)
  assert.equal(httpResponse.headers.get("x-magpie-sign-in"), "expired")
  assert.deepEqual(await httpResponse.json(), httpPayload)

  const bareUnauthorized = createRecorder({ detail: "request rejected" }, 401)
  const bareHooks = await ShadowBotPlugin({}, { fetchImpl: bareUnauthorized.fetchImpl })
  const bareLoader = await bareHooks.auth.loader(async () => ({ access: "token-value" }))
  const bareResponse = await bareLoader.fetch("https://placeholder.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "你好" }] }),
  })
  assert.equal(bareResponse.status, 401)
  assert.equal(bareResponse.headers.get("x-magpie-sign-in"), null)
  assert.deepEqual(await bareResponse.json(), { detail: "request rejected" })

  const bodyUnauthorized = createRecorder({ data: null, success: false, code: 401, msg: "未认证" })
  const bodyHooks = await ShadowBotPlugin({}, { fetchImpl: bodyUnauthorized.fetchImpl })
  const bodyLoader = await bodyHooks.auth.loader(async () => ({ access: "expired-token" }))
  const bodyResponse = await bodyLoader.fetch("https://placeholder.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "你好" }] }),
  })
  assert.equal(bodyResponse.status, 401)
  assert.equal(bodyResponse.headers.get("x-magpie-sign-in"), "expired")
  const bodyPayload = await bodyResponse.json()
  assert.equal(bodyPayload.error.code, "sign_in_required")
  assert.equal(bodyPayload.error.message, "未认证")
})

test("云端 HTTP 403 原样保留状态与正文，不写登录头", async () => {
  const payload = { error: { message: "permission denied" } }
  const recorder = createRecorder(payload, 403)
  const cloudHooks = await ShadowBotPlugin({}, { fetchImpl: recorder.fetchImpl })
  const loader = await cloudHooks.auth.loader(async () => ({ access: "token-value" }))
  const response = await loader.fetch("https://placeholder.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "你好" }] }),
  })
  assert.equal(response.status, 403)
  assert.equal(response.headers.get("x-magpie-sign-in"), null)
  assert.deepEqual(await response.json(), payload)
})

test("云端 HTTP 5xx 原样保留状态与正文", async () => {
  for (const status of [500, 502, 503, 504]) {
    const payload = { error: { message: `upstream ${status}` } }
    const recorder = createRecorder(payload, status)
    const cloudHooks = await ShadowBotPlugin({}, { fetchImpl: recorder.fetchImpl })
    const loader = await cloudHooks.auth.loader(async () => ({ access: "token-value" }))
    const response = await loader.fetch("https://placeholder.invalid/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "你好" }] }),
    })
    assert.equal(response.status, status)
    assert.deepEqual(await response.json(), payload)
  }
})

test("HTTP 200 业务错误按语义映射：402 kept、429 保留 Retry-After、500 转 502", async () => {
  const quotaRecorder = createRecorder({ success: false, code: 402, msg: "积分不足" })
  const quotaHooks = await ShadowBotPlugin({}, { fetchImpl: quotaRecorder.fetchImpl })
  const quotaLoader = await quotaHooks.auth.loader(async () => ({ access: "token-value" }))
  const quotaResponse = await quotaLoader.fetch("https://placeholder.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "你好" }] }),
  })
  assert.equal(quotaResponse.status, 402)
  assert.equal(quotaResponse.headers.get("x-magpie-sign-in"), "kept")
  assert.match((await quotaResponse.json()).error.message, /积分不足/u)

  const limitedRecorder = createRecorder({ success: false, code: 429, msg: "请求过于频繁" })
  limitedRecorder.fetchImpl = async (requestUrl, requestInit) => {
    limitedRecorder.calls.push({ requestUrl: String(requestUrl), requestInit })
    return jsonResponse({ success: false, code: 429, msg: "请求过于频繁" }, 200, { "retry-after": "5" })
  }
  const limitedHooks = await ShadowBotPlugin({}, { fetchImpl: limitedRecorder.fetchImpl })
  const limitedLoader = await limitedHooks.auth.loader(async () => ({ access: "token-value" }))
  const limitedResponse = await limitedLoader.fetch("https://placeholder.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "你好" }] }),
  })
  assert.equal(limitedResponse.status, 429)
  assert.equal(limitedResponse.headers.get("retry-after"), "5")
  assert.match((await limitedResponse.json()).error.message, /请求过于频繁/u)

  const recorder = createRecorder({ success: false, code: 500, msg: "模型暂时不可用" })
  const cloudHooks = await ShadowBotPlugin({}, { fetchImpl: recorder.fetchImpl })
  const loader = await cloudHooks.auth.loader(async () => ({ access: "token-value" }))
  const response = await loader.fetch("https://placeholder.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "你好" }] }),
  })
  assert.equal(response.status, 502)
  const responseBody = await response.json()
  assert.equal(responseBody.error.code, "upstream_error")
  assert.match(responseBody.error.message, /模型暂时不可用/u)
})

test("stream 请求返回聚合后的 SSE，并保留真实 model、usage、正文与 tool_calls", async () => {
  const recorder = createRecorder(
    completionsPayload("glm-5.3-flash", {
      message: {
        content: "先看天气",
        tool_calls: [{ id: "call-1", type: "function", function: { name: "get_weather", arguments: "{}" } }],
      },
      finish_reason: "tool_calls",
    }),
  )
  const cloudHooks = await ShadowBotPlugin({}, { fetchImpl: recorder.fetchImpl })
  const loader = await cloudHooks.auth.loader(async () => ({ key: "token-value" }))

  const response = await loader.fetch("https://placeholder.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: "glm-5.3-flash",
      stream: true,
      messages: [{ role: "user", content: "你好" }],
    }),
  })

  assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8")
  const eventText = await response.text()
  assert.match(eventText, /data: \[DONE\]/u)
  const chunks = eventText
    .split("\n\n")
    .filter((eventLine) => eventLine.startsWith("data: {"))
    .map((eventLine) => JSON.parse(eventLine.slice("data: ".length)))
  assert.equal(chunks.length, 2)
  assert.equal(chunks[0].model, "glm-5.3-flash")
  assert.equal(chunks[0].choices[0].delta.content, "先看天气")
  assert.equal(chunks[0].choices[0].delta.tool_calls[0].function.name, "get_weather")
  assert.equal(chunks[1].choices[0].finish_reason, "tool_calls")
  assert.deepEqual(chunks[1].usage, { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 })
})

test("provider.models 返回静态目录", async () => {
  const models = await hooks.provider.models(undefined, {})
  assert.deepEqual(Object.keys(models), [
    "deepseek-v4.1-flash",
    "glm-5.3-flash",
    "gpt-6-luna",
    "gpt-6.1-sol",
    "deepseek-v4.1-flash-1017",
    "deepseek-v4.1-flash-1017-magic",
  ])
})

test("当前账号额度耗尽（402）时自动切换到同池有额度的账号", async () => {
  const originalToken = process.env[SHADOWBOT_TOKEN_ENV]
  process.env[SHADOWBOT_TOKEN_ENV] = "fake-env-token"
  try {
    const seenTokens = []
    const fetchImpl = async (requestUrl, requestInit) => {
      const authorization = new Headers(requestInit?.headers).get("authorization") || ""
      const token = authorization.replace(/^Bearer\s+/u, "")
      seenTokens.push(token)
      if (token === "fake-auth-token") {
        return jsonResponse({ success: false, code: 402, msg: "积分不足" })
      }
      return jsonResponse(completionsPayload("deepseek-v4.1-flash"))
    }
    const cloudHooks = await ShadowBotPlugin({}, { fetchImpl })
    const loader = await cloudHooks.auth.loader(async () => ({ access: "fake-auth-token" }))
    const response = await loader.fetch("https://placeholder.invalid/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "你好" }] }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(seenTokens, ["fake-auth-token", "fake-env-token"])
    const body = await response.json()
    assert.equal(body.choices[0].message.content, "云端回答")
  } finally {
    if (originalToken === undefined) delete process.env[SHADOWBOT_TOKEN_ENV]
    else process.env[SHADOWBOT_TOKEN_ENV] = originalToken
  }
})

test("所有账号都额度耗尽时返回最后一个 402 错误", async () => {
  const originalToken = process.env[SHADOWBOT_TOKEN_ENV]
  process.env[SHADOWBOT_TOKEN_ENV] = "fake-env-token"
  try {
    const fetchImpl = async () => jsonResponse({ success: false, code: 402, msg: "积分不足" })
    const cloudHooks = await ShadowBotPlugin({}, { fetchImpl })
    const loader = await cloudHooks.auth.loader(async () => ({ access: "fake-auth-token" }))
    const response = await loader.fetch("https://placeholder.invalid/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "你好" }] }),
    })
    assert.equal(response.status, 402)
    const body = await response.json()
    assert.match(body.error.message, /积分不足/u)
  } finally {
    if (originalToken === undefined) delete process.env[SHADOWBOT_TOKEN_ENV]
    else process.env[SHADOWBOT_TOKEN_ENV] = originalToken
  }
})

import assert from "node:assert/strict"
import test from "node:test"

import {
  SHADOWBOT_BASE_URL,
  SHADOWBOT_CHAT_COMPLETIONS_PATH,
  SHADOWBOT_CHAT_RESPONSES_PATH,
  SHADOWBOT_NATIVE_CHAT_PATH,
  SHADOWBOT_ROLE_CODE,
  ShadowBotCloudError,
  chatPathForModel,
  createTransport,
  parseChatCompletion,
} from "../src/transport.mjs"

import { completionsPayload, jsonResponse, responsesPayload } from "./support.mjs"

test("非 gpt 模型发到 completions，透传参数并解析 tool_calls", async () => {
  const calls = []
  const transport = createTransport({
    fetchImpl: async (requestUrl, requestInit) => {
      calls.push({ requestUrl, requestInit })
      return jsonResponse(
        completionsPayload("deepseek-v4.1-flash", {
          message: {
            content: "",
            tool_calls: [{ id: "call-1", type: "function", function: { name: "get_weather", arguments: "{}" } }],
          },
          finish_reason: "tool_calls",
        }),
      )
    },
  })
  const messages = [
    { role: "system", content: "你是助手" },
    { role: "user", content: "你好" },
  ]
  const tools = [{ type: "function", function: { name: "get_weather", parameters: { type: "object" } } }]

  const completion = await transport.chat({
    model: "deepseek-v4.1-flash",
    messages,
    token: "token-value",
    temperature: 0.4,
    maxTokens: 128,
    reasoningEffort: "high",
    tools,
    toolChoice: "auto",
    signal: AbortSignal.timeout(1000),
  })

  assert.equal(calls.length, 1)
  assert.equal(calls[0].requestUrl, `${SHADOWBOT_BASE_URL}${SHADOWBOT_CHAT_COMPLETIONS_PATH}`)
  assert.equal(calls[0].requestInit.method, "POST")
  assert.equal(calls[0].requestInit.headers.get("authorization"), "Bearer token-value")
  const requestBody = JSON.parse(calls[0].requestInit.body)
  assert.deepEqual(requestBody, {
    roleCode: SHADOWBOT_ROLE_CODE,
    model: "deepseek-v4.1-flash",
    stream: false,
    messages,
    temperature: 0.4,
    max_tokens: 128,
    reasoning_effort: "high",
    tools,
    tool_choice: "auto",
  })
  for (const forbiddenField of ["chatId", "sessionId", "appId"]) {
    assert.equal(Object.hasOwn(requestBody, forbiddenField), false)
  }
  assert.equal(completion.content, "")
  assert.deepEqual(completion.toolCalls, [
    { id: "call-1", type: "function", function: { name: "get_weather", arguments: "{}" } },
  ])
  assert.equal(completion.finishReason, "tool_calls")
})

test("六个模型按 native 与 gpt 前缀选择云端路径", () => {
  const modelExpectations = [
    ["deepseek-v4.1-flash", SHADOWBOT_CHAT_COMPLETIONS_PATH],
    ["glm-5.3-flash", SHADOWBOT_CHAT_COMPLETIONS_PATH],
    ["gpt-6-luna", SHADOWBOT_CHAT_RESPONSES_PATH],
    ["gpt-6.1-sol", SHADOWBOT_CHAT_RESPONSES_PATH],
    ["deepseek-v4.1-flash-1017", SHADOWBOT_NATIVE_CHAT_PATH],
    ["deepseek-v4.1-flash-1017-magic", SHADOWBOT_NATIVE_CHAT_PATH],
  ]
  for (const [modelId, expectedPath] of modelExpectations) {
    assert.equal(chatPathForModel(modelId), expectedPath)
  }
})

test("gpt 模型解析 responses 的 output_text 与 usage", async () => {
  const calls = []
  const transport = createTransport({
    fetchImpl: async (requestUrl, requestInit) => {
      calls.push({ requestUrl, requestInit })
      return jsonResponse(responsesPayload("gpt-6.1-sol"))
    },
  })

  const completion = await transport.chat({ model: "gpt-6.1-sol", messages: [{ role: "user", content: "你好" }], token: "token-value" })

  assert.equal(calls[0].requestUrl, `${SHADOWBOT_BASE_URL}${SHADOWBOT_CHAT_RESPONSES_PATH}`)
  assert.equal(completion.content, "云端回答")
  assert.equal(completion.reasoning, "")
  assert.equal(completion.finishReason, "stop")
  assert.deepEqual(completion.usage, { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 })
})

test("gpt 模型把 chat 形状的 tools 转成 responses 形状", async () => {
  const calls = []
  const parameters = { type: "object", properties: { city: { type: "string" } }, required: ["city"] }
  const transport = createTransport({
    fetchImpl: async (requestUrl, requestInit) => {
      calls.push({ requestUrl, requestInit })
      return jsonResponse(
        responsesPayload("gpt-6-luna", {
          output: [{ type: "function_call", name: "get_weather", arguments: "{\"city\":\"北京\"}", call_id: "call-9" }],
        }),
      )
    },
  })

  const completion = await transport.chat({
    model: "gpt-6-luna",
    messages: [{ role: "user", content: "北京天气" }],
    token: "token-value",
    tools: [{ type: "function", function: { name: "get_weather", description: "查询天气", parameters } }],
    toolChoice: { type: "function", function: { name: "get_weather" } },
  })

  const requestBody = JSON.parse(calls[0].requestInit.body)
  assert.deepEqual(requestBody.tools, [{ type: "function", name: "get_weather", description: "查询天气", parameters }])
  assert.deepEqual(requestBody.tool_choice, { type: "function", name: "get_weather" })
  assert.deepEqual(completion.toolCalls, [
    { id: "call-9", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"北京\"}" } },
  ])
  assert.equal(completion.finishReason, "tool_calls")
})

test("gpt 模型把工具历史转成 responses 的 function_call 与 function_call_output", async () => {
  const calls = []
  const transport = createTransport({
    fetchImpl: async (requestUrl, requestInit) => {
      calls.push({ requestUrl, requestInit })
      return jsonResponse(responsesPayload("gpt-6.1-sol"))
    },
  })
  const messages = [
    { role: "user", content: "调用 ping 工具。" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "ping", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: "call_1", content: "pong" },
    { role: "user", content: "工具返回了什么？" },
  ]

  await transport.chat({
    model: "gpt-6.1-sol",
    messages,
    token: "token-value",
    tools: [{ type: "function", function: { name: "ping", parameters: { type: "object" } } }],
  })

  const requestBody = JSON.parse(calls[0].requestInit.body)
  assert.deepEqual(requestBody.messages, [
    { role: "user", content: "调用 ping 工具。" },
    { type: "function_call", call_id: "call_1", name: "ping", arguments: "{}" },
    { type: "function_call_output", call_id: "call_1", output: "pong" },
    { role: "user", content: "工具返回了什么？" },
  ])
})

test("native 模型发送 user、recordList、roleCode，并忽略工具参数", async () => {
  const calls = []
  const transport = createTransport({
    fetchImpl: async (requestUrl, requestInit) => {
      calls.push({ requestUrl, requestInit })
      return jsonResponse({
        code: 200,
        success: true,
        data: {
          choices: [{ message: { role: "assistant", content: "OK", reasoning_content: "思考" }, finish_reason: "stop" }],
        },
      })
    },
  })

  const completion = await transport.chat({
    model: "deepseek-v4.1-flash-1017-magic",
    messages: [
      { role: "system", content: "你是助手" },
      { role: "user", content: "只回复OK" },
    ],
    token: "token-value",
    temperature: 0.7,
    maxTokens: 32,
    reasoningEffort: "high",
    tools: [{ type: "function", function: { name: "ignored" } }],
  })

  assert.equal(calls[0].requestUrl, `${SHADOWBOT_BASE_URL}${SHADOWBOT_NATIVE_CHAT_PATH}`)
  const requestBody = JSON.parse(calls[0].requestInit.body)
  assert.deepEqual(Object.keys(requestBody).sort(), ["recordList", "roleCode", "user"])
  assert.deepEqual(requestBody.recordList, [])
  assert.equal(requestBody.roleCode, "magic-block")
  assert.match(requestBody.user, /\[系统\]/u)
  assert.equal(completion.content, "OK")
  assert.equal(completion.reasoning, "思考")
})

test("input 兜底包装成单条 user 消息，messages 优先", async () => {
  const calls = []
  const transport = createTransport({
    token: "token-value",
    fetchImpl: async (requestUrl, requestInit) => {
      calls.push({ requestUrl, requestInit })
      return jsonResponse(completionsPayload())
    },
  })

  await transport.chat({ model: "deepseek-v4.1-flash", input: "你好" })
  assert.deepEqual(JSON.parse(calls[0].requestInit.body).messages, [{ role: "user", content: "你好" }])

  const explicitMessages = [{ role: "user", content: "来自 messages" }]
  await transport.chat({ model: "deepseek-v4.1-flash", messages: explicitMessages, input: "忽略这段" })
  assert.deepEqual(JSON.parse(calls[1].requestInit.body).messages, explicitMessages)
})

test("允许覆盖基址，仍走同一组云端路径", async () => {
  const calls = []
  const transport = createTransport({
    baseURL: "https://proxy.example.test/",
    token: "token-value",
    fetchImpl: async (requestUrl) => {
      calls.push(requestUrl)
      return jsonResponse(completionsPayload())
    },
  })

  await transport.chat({ model: "deepseek-v4.1-flash", input: "你好" })

  assert.equal(transport.baseURL, "https://proxy.example.test")
  assert.equal(calls[0], `https://proxy.example.test${SHADOWBOT_CHAT_COMPLETIONS_PATH}`)
})

test("缺少 token 时报告 sign_in_required 且不联网", async () => {
  let requestCount = 0
  const transport = createTransport({
    fetchImpl: async () => {
      requestCount += 1
      return jsonResponse(completionsPayload())
    },
  })

  await assert.rejects(
    () => transport.chat({ model: "deepseek-v4.1-flash", input: "你好" }),
    (error) => {
      assert.ok(error instanceof ShadowBotCloudError)
      assert.equal(error.status, 401)
      assert.equal(error.code, "sign_in_required")
      assert.match(error.message, /SHADOWBOT_ACCESS_TOKEN/u)
      return true
    },
  )
  assert.equal(requestCount, 0)
})

test("缺少模型或空消息被拒绝，不发请求", async () => {
  let requestCount = 0
  const transport = createTransport({
    token: "token-value",
    fetchImpl: async () => {
      requestCount += 1
      return jsonResponse(completionsPayload())
    },
  })

  await assert.rejects(() => transport.chat({ messages: [{ role: "user", content: "你好" }] }), /缺少模型 ID/u)
  await assert.rejects(() => transport.chat({ model: "deepseek-v4.1-flash", messages: [], input: "   " }), /没有可发送的文本/u)
  assert.equal(requestCount, 0)
})

test("云端 401 保留状态并标记登录失效，403 原样保留状态与正文", async () => {
  const unauthorizedTransport = createTransport({
    fetchImpl: async () => jsonResponse({ success: false, msg: "token 已过期" }, 401),
  })
  await assert.rejects(
    () => unauthorizedTransport.chat({ model: "deepseek-v4.1-flash", input: "你好", token: "expired-token" }),
    (error) => {
      assert.equal(error.status, 401)
      assert.equal(error.signIn, "expired")
      assert.equal(error.passthrough, true)
      assert.match(error.message, /token 已过期/u)
      return true
    },
  )

  const forbiddenTransport = createTransport({
    fetchImpl: async () => jsonResponse({ success: false, msg: "token 已过期" }, 403),
  })
  await assert.rejects(
    () => forbiddenTransport.chat({ model: "deepseek-v4.1-flash", input: "你好", token: "expired-token" }),
    (error) => {
      assert.equal(error.status, 403)
      assert.equal(error.signIn, "")
      assert.equal(error.passthrough, true)
      assert.match(error.message, /token 已过期/u)
      return true
    },
  )
})

test("裸 401 没有登录失效证据时不标记 signIn", async () => {
  const transport = createTransport({
    fetchImpl: async () => jsonResponse({ detail: "request rejected" }, 401),
  })
  await assert.rejects(
    () => transport.chat({ model: "deepseek-v4.1-flash", input: "你好", token: "token-value" }),
    (error) => {
      assert.equal(error.status, 401)
      assert.equal(error.signIn, "")
      assert.equal(error.passthrough, true)
      return true
    },
  )
})

test("云端 500 与 400 保留上游状态与 upstream_error 分类", async () => {
  for (const upstreamStatus of [500, 400]) {
    const transport = createTransport({
      fetchImpl: async () => jsonResponse({ message: "服务繁忙" }, upstreamStatus),
    })

    await assert.rejects(
      () => transport.chat({ model: "deepseek-v4.1-flash", input: "你好", token: "token-value" }),
      (error) => {
        assert.equal(error.status, upstreamStatus)
        assert.equal(error.code, "upstream_error")
        assert.match(error.message, /服务繁忙/u)
        return true
      },
    )
  }
})

test("响应体 code 401 转成 sign_in_required", async () => {
  const transport = createTransport({
    fetchImpl: async () => jsonResponse({ data: null, success: false, code: 401, msg: "未认证" }),
  })

  await assert.rejects(
    () => transport.chat({ model: "deepseek-v4.1-flash", input: "你好", token: "token-value" }),
    (error) => {
      assert.equal(error.status, 401)
      assert.equal(error.code, "sign_in_required")
      assert.match(error.message, /未认证/u)
      return true
    },
  )
})

test("响应体 code 429 转成 429 并保留 Retry-After", async () => {
  const transport = createTransport({
    fetchImpl: async () => jsonResponse({ success: false, code: 429, msg: "限流" }, 200, { "retry-after": "9" }),
  })

  await assert.rejects(
    () => transport.chat({ model: "deepseek-v4.1-flash", input: "你好", token: "token-value" }),
    (error) => {
      assert.equal(error.status, 429)
      assert.equal(error.retryAfter, "9")
      return true
    },
  )
})

test("HTTP 200 但 success 为 false 时按 upstream_error 抛出，保留 msg", async () => {
  const transport = createTransport({
    fetchImpl: async () => jsonResponse({ success: false, code: 500, msg: "模型暂时不可用" }),
  })

  await assert.rejects(
    () => transport.chat({ model: "gpt-6-luna", input: "你好", token: "token-value" }),
    (error) => {
      assert.equal(error.status, 502)
      assert.equal(error.code, "upstream_error")
      assert.match(error.message, /模型暂时不可用/u)
      return true
    },
  )
})

test("网络失败转成 upstream_unavailable，取消原样抛出", async () => {
  const offlineTransport = createTransport({
    fetchImpl: async () => {
      throw new TypeError("connect ECONNREFUSED")
    },
  })
  await assert.rejects(
    () => offlineTransport.chat({ model: "deepseek-v4.1-flash", input: "你好", token: "token-value" }),
    (error) => {
      assert.equal(error.status, 0)
      assert.equal(error.code, "upstream_unavailable")
      assert.match(error.message, /连不上 ShadowBot 云端/u)
      return true
    },
  )

  const abortError = Object.assign(new Error("aborted"), { name: "AbortError" })
  const abortTransport = createTransport({
    fetchImpl: async () => {
      throw abortError
    },
  })
  await assert.rejects(
    () => abortTransport.chat({ model: "deepseek-v4.1-flash", input: "你好", token: "token-value" }),
    (error) => error.name === "AbortError",
  )
})

test("上游没有 usage 时 parseChatCompletion 不编造零用量", () => {
  const completion = parseChatCompletion({
    choices: [{ message: { content: "回答" }, finish_reason: "stop" }],
  })
  assert.equal(completion.usage, undefined)
})

test("parseChatCompletion 解析 completions 的 message 与 usage", () => {
  const completion = parseChatCompletion({
    code: 200,
    data: {
      model: "glm-5.3-flash",
      choices: [{ message: { content: [{ type: "text", text: "分片" }, { type: "text", text: "文本" }], reasoning_content: "思考" }, finish_reason: "length" }],
      usage: { prompt_tokens: 4, completion_tokens: 6 },
    },
  })

  assert.equal(completion.content, "分片文本")
  assert.equal(completion.reasoning, "思考")
  assert.equal(completion.finishReason, "length")
  assert.equal(completion.model, "glm-5.3-flash")
  assert.deepEqual(completion.usage, { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 })
})

test("parseChatCompletion 兼容旧 function_call", () => {
  const completion = parseChatCompletion({
    choices: [{ message: { content: "", function_call: { name: "get_weather", arguments: "{}" } } }],
  })
  assert.deepEqual(completion.toolCalls, [
    { id: "", type: "function", function: { name: "get_weather", arguments: "{}" } },
  ])
  assert.equal(completion.finishReason, "tool_calls")
})

test("parseChatCompletion 解析 responses 的 output_text 与 input/output usage", () => {
  const completion = parseChatCompletion(responsesPayload("gpt-6-luna"))

  assert.equal(completion.content, "云端回答")
  assert.equal(completion.reasoning, "")
  assert.equal(completion.finishReason, "stop")
  assert.equal(completion.model, "gpt-6-luna")
  assert.deepEqual(completion.usage, { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 })
})

test("parseChatCompletion 把 responses 的 incomplete 状态表示成 length", () => {
  const completion = parseChatCompletion({
    model: "gpt-6.1-sol",
    status: "incomplete",
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "未完成" }] }],
    usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
  })

  assert.equal(completion.finishReason, "length")
  assert.equal(completion.usage.total_tokens, 3)
})

test("响应缺少 choices、output 或 message 时报 upstream_error", async () => {
  const transport = createTransport({
    fetchImpl: async () => jsonResponse({ model: "gpt-6-luna", output: [] }),
  })

  await assert.rejects(
    () => transport.chat({ model: "gpt-6-luna", input: "你好", token: "token-value" }),
    (error) => {
      assert.equal(error.status, 502)
      assert.equal(error.code, "upstream_error")
      assert.match(error.message, /choices 或 output/u)
      return true
    },
  )

  assert.throws(
    () => parseChatCompletion({ code: 200, data: {} }),
    (error) => {
      assert.equal(error.code, "upstream_error")
      assert.match(error.message, /choices 或 output/u)
      return true
    },
  )
})

test("createTransport 对缺少 baseURL 或 fetchImpl 立即报错", () => {
  assert.throws(() => createTransport({ baseURL: "", fetchImpl: async () => jsonResponse({}) }), /baseURL/u)
  assert.throws(() => createTransport({ baseURL: SHADOWBOT_BASE_URL, fetchImpl: null }), /fetchImpl/u)
})

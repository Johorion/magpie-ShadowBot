import assert from "node:assert/strict"
import test from "node:test"

import {
  SHADOWBOT_TOKEN_ENV,
  isTokenShaped,
  normalizeShadowBotToken,
  resolveShadowBotToken,
  resolveShadowBotTokenList,
} from "../src/credential.mjs"

test("normalizeShadowBotToken 去掉 Bearer 前缀、引号与空白", () => {
  assert.equal(normalizeShadowBotToken("  fake-token-0001  "), "fake-token-0001")
  assert.equal(normalizeShadowBotToken("Bearer fake-token-0002"), "fake-token-0002")
  assert.equal(normalizeShadowBotToken("bearer   fake-token-0003"), "fake-token-0003")
  assert.equal(normalizeShadowBotToken('"fake-token-0004"'), "fake-token-0004")
  assert.equal(normalizeShadowBotToken(null), "")
  assert.equal(normalizeShadowBotToken(undefined), "")
  assert.equal(normalizeShadowBotToken("   "), "")
})

test("isTokenShaped 拒绝过短与含空白的值", () => {
  assert.equal(isTokenShaped("fake-token-0001"), true)
  assert.equal(isTokenShaped("11111111-2222-3333-4444-555555555555"), true)
  assert.equal(isTokenShaped("short"), false)
  assert.equal(isTokenShaped("fake token"), false)
  assert.equal(isTokenShaped(""), false)
})

test("resolveShadowBotToken 接受字符串、access、key、token 与环境变量", () => {
  assert.equal(resolveShadowBotToken("fake-string-token", {}).token, "fake-string-token")
  assert.equal(resolveShadowBotToken({ access: "fake-access-token" }, {}).token, "fake-access-token")
  assert.equal(resolveShadowBotToken({ key: "fake-key-token" }, {}).token, "fake-key-token")
  assert.equal(resolveShadowBotToken({ token: "Bearer fake-token-value" }, {}).token, "fake-token-value")
  assert.equal(resolveShadowBotToken(undefined, { [SHADOWBOT_TOKEN_ENV]: "fake-env-token" }).source, "env")
  assert.equal(resolveShadowBotToken({ access: "fake-auth-token" }, { [SHADOWBOT_TOKEN_ENV]: "fake-env-token" }).source, "auth")
})

test("没有任何凭据时返回结构化 sign_in_required 并点名两个登录入口", () => {
  const missing = resolveShadowBotToken(undefined, {})
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, "sign_in_required")
  assert.equal(missing.error.type, "authentication_error")
  assert.match(missing.error.message, /浏览器登录/u)
  assert.match(missing.error.message, /从本机导入/u)
  assert.match(missing.error.message, new RegExp(SHADOWBOT_TOKEN_ENV, "u"))
  assert.equal(missing.error.message.includes("粘贴"), false)
})

test("resolveShadowBotTokenList 按 auth 优先、env 兜底返回去重后的账号池", () => {
  const both = resolveShadowBotTokenList(
    { access: "fake-auth-token" },
    { [SHADOWBOT_TOKEN_ENV]: "fake-env-token" },
  )
  assert.deepEqual(both, [
    { token: "fake-auth-token", source: "auth" },
    { token: "fake-env-token", source: "env" },
  ])

  const deduped = resolveShadowBotTokenList(
    { access: "fake-same-token" },
    { [SHADOWBOT_TOKEN_ENV]: "fake-same-token" },
  )
  assert.deepEqual(deduped, [{ token: "fake-same-token", source: "auth" }])

  assert.deepEqual(resolveShadowBotTokenList(undefined, {}), [])
  assert.deepEqual(resolveShadowBotTokenList(undefined, { [SHADOWBOT_TOKEN_ENV]: "fake-env-token" }), [
    { token: "fake-env-token", source: "env" },
  ])
})

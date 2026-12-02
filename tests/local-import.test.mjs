import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import {
  LOCAL_IMPORT_HINT,
  SHADOWBOT_DESKTOP_ACCOUNT_PATH,
  SHADOWBOT_DESKTOP_ORIGIN,
  fetchDesktopAccount,
  fieldIgnoreCase,
  importLocalCredentials,
  readLevelDbTokens,
  readLogTokens,
  shadowBotDataDirectories,
  tokensFromLevelDbText,
  tokensFromLogText,
} from "../src/local-import.mjs"

import { jsonResponse } from "./support.mjs"

const DESKTOP_TOKEN = "11111111-2222-3333-4444-555555555555"
const CACHED_TOKEN = "66666666-7777-8888-9999-aaaaaaaaaaaa"
const LOGGED_TOKEN = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff"
const OTHER_TOKEN = "12345678-90ab-cdef-1234-567890abcdef"

function storedRecord(keyName, token) {
  return `${keyName}%\u0001${token}\u0001,`
}

function createTempDirectory(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

test("fieldIgnoreCase 不区分大小写地取字段", () => {
  assert.equal(fieldIgnoreCase({ AccessToken: "fake-token" }, ["accessToken"]), "fake-token")
  assert.equal(fieldIgnoreCase({ displayname: "小写显示名" }, ["DisplayName"]), "小写显示名")
  assert.equal(fieldIgnoreCase({}, ["name"]), "")
  assert.equal(fieldIgnoreCase(null, ["name"]), "")
})

test("tokensFromLevelDbText 解析五种 localStorage 键名", () => {
  const text = [
    storedRecord("XBOT_ACCESS_TOKEN", DESKTOP_TOKEN),
    storedRecord("ACCESS_TOKEN", CACHED_TOKEN),
    storedRecord("access_token", OTHER_TOKEN),
    storedRecord("accessToken", "abcdefgh-1111-2222-3333-444444444444"),
    storedRecord("token", "abcdefgh-5555-6666-7777-888888888888"),
    "https://www.yingdao.com/not-a-token",
  ].join("")
  assert.deepEqual(tokensFromLevelDbText(text), [
    DESKTOP_TOKEN,
    CACHED_TOKEN,
    OTHER_TOKEN,
    "abcdefgh-1111-2222-3333-444444444444",
    "abcdefgh-5555-6666-7777-888888888888",
  ])
})

test("tokensFromLevelDbText 忽略 URL 与过短的值", () => {
  const text = "ACCESS_TOKEN%\u0001https://console.yingdao.com\u0001ACCESS_TOKEN%\u0001short\u0001"
  assert.deepEqual(tokensFromLevelDbText(text), [])
})

test("tokensFromLogText 解析 current token 行", () => {
  const text = [
    "2026-12-01 10:00:00 start Token Refresh: current token:[bbbbbbbb-cccc-dddd-eeee-ffffffffffff]",
    "2026-12-01 10:05:00 start Token Refresh: current token:[bbbbbbbb-cccc-dddd-eeee-ffffffffffff]",
    "2026-12-01 10:10:00 start Token Refresh: current token:[]",
  ].join("\n")
  assert.deepEqual(tokensFromLogText(text), [LOGGED_TOKEN])
})

test("readLevelDbTokens 兼容 UTF-16 存储、camelCase 键与重复键", (testContext) => {
  const levelDbDirectory = createTempDirectory("shadowbot-leveldb-")
  testContext.after(() => rmSync(levelDbDirectory, { recursive: true, force: true }))
  writeFileSync(
    join(levelDbDirectory, "000003.log"),
    Buffer.from(`${storedRecord("ACCESS_TOKEN", CACHED_TOKEN)}${storedRecord("ACCESS_TOKEN", CACHED_TOKEN)}`, "utf16le"),
  )
  writeFileSync(join(levelDbDirectory, "000005.ldb"), Buffer.from(storedRecord("accessToken", OTHER_TOKEN), "latin1"))
  writeFileSync(join(levelDbDirectory, "MANIFEST-000001"), "ACCESS_TOKEN%\u0001ignored-token-value")

  const credentials = readLevelDbTokens([levelDbDirectory])
  assert.deepEqual(credentials.map((credential) => credential.token), [CACHED_TOKEN, OTHER_TOKEN])
  assert.equal(credentials[0].source, "leveldb")
  assert.match(credentials[0].label, /000003\.log/u)
})

test("readLogTokens 从日志目录读出 token 并标注来源文件", (testContext) => {
  const logDirectory = createTempDirectory("shadowbot-log-")
  testContext.after(() => rmSync(logDirectory, { recursive: true, force: true }))
  writeFileSync(
    join(logDirectory, "20261201.log"),
    `start Token Refresh: current token:[${LOGGED_TOKEN}]\n`,
  )

  const credentials = readLogTokens([logDirectory])
  assert.deepEqual(credentials.map((credential) => credential.token), [LOGGED_TOKEN])
  assert.equal(credentials[0].source, "log")
  assert.match(credentials[0].label, /20261201\.log/u)
})

test("fetchDesktopAccount 读取 Data.loggedIn 与 AccessToken，兼容全小写字段，不返回原始 payload", async () => {
  const requests = []
  const upperCaseAccount = await fetchDesktopAccount({
    fetchImpl: async (requestUrl) => {
      requests.push(requestUrl)
      return jsonResponse({ Data: { loggedIn: true, AccessToken: DESKTOP_TOKEN, DisplayName: "测试账号" } })
    },
  })
  assert.equal(upperCaseAccount.ok, true)
  assert.equal(upperCaseAccount.loggedIn, true)
  assert.equal(upperCaseAccount.token, DESKTOP_TOKEN)
  assert.equal(upperCaseAccount.label, "测试账号")
  assert.equal(Object.hasOwn(upperCaseAccount, "data"), false)
  assert.equal(requests[0], `${SHADOWBOT_DESKTOP_ORIGIN}${SHADOWBOT_DESKTOP_ACCOUNT_PATH}`)

  const lowerCaseAccount = await fetchDesktopAccount({
    fetchImpl: async () => jsonResponse({ data: { loggedIn: true, accessToken: CACHED_TOKEN, displayName: "小写账号" } }),
  })
  assert.equal(lowerCaseAccount.token, CACHED_TOKEN)
  assert.equal(lowerCaseAccount.label, "小写账号")
})

test("fetchDesktopAccount 把未登录、非 2xx 与连不上区分开", async () => {
  const loggedOutAccount = await fetchDesktopAccount({
    fetchImpl: async () => jsonResponse({ Data: { loggedIn: false } }),
  })
  assert.equal(loggedOutAccount.ok, true)
  assert.equal(loggedOutAccount.loggedIn, false)
  assert.equal(loggedOutAccount.token, "")

  const httpFailure = await fetchDesktopAccount({
    fetchImpl: async () => jsonResponse({ error: "boom" }, 500),
  })
  assert.equal(httpFailure.ok, false)
  assert.match(httpFailure.error, /HTTP 500/u)

  const unreachable = await fetchDesktopAccount({
    fetchImpl: async () => {
      throw new TypeError("connect ECONNREFUSED 127.0.0.1:42500")
    },
  })
  assert.equal(unreachable.ok, false)
  assert.equal(unreachable.reason, "unreachable")
  assert.match(unreachable.error, /读不到 ShadowBot 桌面端账号接口/u)
})

test("importLocalCredentials 桌面端已登录时优先返回当前账号", async () => {
  const result = await importLocalCredentials({
    fetchImpl: async () => jsonResponse({ Data: { loggedIn: true, AccessToken: DESKTOP_TOKEN, DisplayName: "测试账号" } }),
    levelDbDirectories: [],
    logDirectories: [],
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.credentials, [{ token: DESKTOP_TOKEN, label: "测试账号", source: "desktop" }])
  assert.deepEqual(result.notes, [])
  assert.equal(Object.hasOwn(result, "desktop"), false)
})

test("importLocalCredentials 桌面端未登录时回落到本机缓存与日志，多账号全部返回", (testContext) => {
  const levelDbDirectory = createTempDirectory("shadowbot-leveldb-")
  const logDirectory = createTempDirectory("shadowbot-log-")
  testContext.after(() => {
    rmSync(levelDbDirectory, { recursive: true, force: true })
    rmSync(logDirectory, { recursive: true, force: true })
  })
  writeFileSync(join(levelDbDirectory, "000003.log"), Buffer.from(storedRecord("ACCESS_TOKEN", CACHED_TOKEN), "latin1"))
  writeFileSync(join(logDirectory, "20261201.log"), `current token:[${LOGGED_TOKEN}]\n`)

  return importLocalCredentials({
    fetchImpl: async () => jsonResponse({ Data: { loggedIn: false } }),
    levelDbDirectories: [levelDbDirectory],
    logDirectories: [logDirectory],
  }).then((result) => {
    assert.equal(result.ok, true)
    assert.deepEqual(result.credentials.map((credential) => credential.token), [CACHED_TOKEN, LOGGED_TOKEN])
    assert.deepEqual(result.notes, ["ShadowBot 桌面端当前没有登录，token 来自本机缓存或日志。"])
  })
})

test("importLocalCredentials 合并桌面端、缓存与日志的多个不同 token", (testContext) => {
  const levelDbDirectory = createTempDirectory("shadowbot-leveldb-")
  const logDirectory = createTempDirectory("shadowbot-log-")
  testContext.after(() => {
    rmSync(levelDbDirectory, { recursive: true, force: true })
    rmSync(logDirectory, { recursive: true, force: true })
  })
  writeFileSync(join(levelDbDirectory, "000003.log"), Buffer.from(storedRecord("ACCESS_TOKEN", CACHED_TOKEN), "latin1"))
  writeFileSync(join(logDirectory, "20261201.log"), `current token:[${LOGGED_TOKEN}]\ncurrent token:[${CACHED_TOKEN}]\n`)

  return importLocalCredentials({
    fetchImpl: async () =>
      jsonResponse({ Data: { loggedIn: true, AccessToken: DESKTOP_TOKEN, DisplayName: "当前账号" } }),
    levelDbDirectories: [levelDbDirectory],
    logDirectories: [logDirectory],
  }).then((result) => {
    assert.equal(result.ok, true)
    assert.deepEqual(result.credentials.map((credential) => credential.token), [
      DESKTOP_TOKEN,
      CACHED_TOKEN,
      LOGGED_TOKEN,
    ])
    assert.deepEqual(result.credentials.map((credential) => credential.source), ["desktop", "leveldb", "log"])
  })
})

test("importLocalCredentials 找不到任何 token 时给出明确提示", async () => {
  const result = await importLocalCredentials({
    fetchImpl: async () => {
      throw new TypeError("connect ECONNREFUSED 127.0.0.1:42500")
    },
    levelDbDirectories: [],
    logDirectories: [],
  })
  assert.equal(result.ok, false)
  assert.match(result.error, /先启动并登录 ShadowBot/u)
  assert.match(result.error, /浏览器登录/u)
  assert.match(result.error, /读不到 ShadowBot 桌面端账号接口/u)
  assert.deepEqual(result.credentials, [])
})

test("importLocalCredentials 在桌面端已登录但缺 token 时回落到缓存", (testContext) => {
  const levelDbDirectory = createTempDirectory("shadowbot-leveldb-")
  testContext.after(() => rmSync(levelDbDirectory, { recursive: true, force: true }))
  writeFileSync(join(levelDbDirectory, "000003.log"), Buffer.from(storedRecord("ACCESS_TOKEN", CACHED_TOKEN), "latin1"))

  return importLocalCredentials({
    fetchImpl: async () => jsonResponse({ Data: { loggedIn: true, DisplayName: "缺 token 的账号" } }),
    levelDbDirectories: [levelDbDirectory],
    logDirectories: [],
  }).then((result) => {
    assert.equal(result.ok, true)
    assert.deepEqual(result.credentials.map((credential) => credential.token), [CACHED_TOKEN])
    assert.equal(result.credentials[0].source, "leveldb")
  })
})

test("importLocalCredentials 不执行真实网络与文件读取时返回可读错误", async () => {
  const result = await importLocalCredentials({
    fetchImpl: null,
    levelDbDirectories: [],
    logDirectories: [],
  })
  assert.equal(result.ok, false)
  assert.equal(result.error, LOCAL_IMPORT_HINT)
})

test("shadowBotDataDirectories 按平台给出 cef_main 缓存与日志目录", () => {
  const windowsDirectories = shadowBotDataDirectories(
    { LOCALAPPDATA: "X:\\LocalAppData", APPDATA: "X:\\RoamingAppData" },
    "win32",
  )
  assert.deepEqual(windowsDirectories.levelDbDirectories, [
    join("X:\\LocalAppData", "ShadowBot", "cef_main", "cache", "Local Storage", "leveldb"),
    join("X:\\RoamingAppData", "ShadowBot", "cef_main", "cache", "Local Storage", "leveldb"),
  ])
  assert.deepEqual(windowsDirectories.logDirectories, [
    join("X:\\LocalAppData", "ShadowBot", "log"),
    join("X:\\RoamingAppData", "ShadowBot", "log"),
  ])

  const linuxDirectories = shadowBotDataDirectories({ XDG_CONFIG_HOME: "/tmp/xdg-config" }, "linux")
  assert.ok(linuxDirectories.logDirectories.some((directoryPath) => directoryPath.endsWith(join("ShadowBot", "log"))))
  const macDirectories = shadowBotDataDirectories({}, "darwin")
  assert.ok(macDirectories.levelDbDirectories.length > 0)
})

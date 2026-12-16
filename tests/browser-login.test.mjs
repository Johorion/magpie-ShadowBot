import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import test from "node:test"

import {
  BROWSER_ENV,
  BROWSER_PROFILE_PREFIX,
  SHADOWBOT_CONSOLE_LOGIN_URL,
  SHADOWBOT_REGISTER_BASE_URL,
  SHADOWBOT_REGISTER_URL,
  SHADOWBOT_TOKEN_STORAGE_KEYS,
  browserLogin,
  chromiumBrowserCandidates,
  createChromiumRuntime,
  findChromiumBrowser,
} from "../src/browser-login.mjs"

const idlePreparePage = async () => ({ close() {} })

function createFakeRuntime({
  storageSequence = [[""]],
  launchError = "",
  connectNullTimes = 0,
  registerEntryResult = "present",
  cookieTokens = [],
} = {}) {
  const state = { launches: [], closeCount: 0, expressions: [], connectCount: 0, cookieQueries: 0 }
  return {
    state,
    async launch({ executablePath, profileDirectory, url }) {
      state.launches.push({ executablePath, profileDirectory, url })
      if (launchError) throw new Error(launchError)
      return {
        port: 9222,
        async close() {
          state.closeCount += 1
        },
      }
    },
    async connectPage() {
      state.connectCount += 1
      if (state.connectCount <= connectNullTimes) return null
      const storedValues = storageSequence[Math.min(state.connectCount - connectNullTimes - 1, storageSequence.length - 1)] ?? []
      return {
        async evaluate(expression) {
          state.expressions.push(expression)
          if (expression.includes("xybot-sso-login")) return registerEntryResult
          return JSON.stringify(storedValues)
        },
        async cookies() {
          state.cookieQueries += 1
          return cookieTokens
        },
        async close() {},
      }
    },
  }
}

test("browserLogin 用临时 profile 打开登录页，读到 token 后校验并只返回 access", async () => {
  const runtime = createFakeRuntime({ storageSequence: [["fake-console-token-0001"]] })
  const verifiedTokens = []
  const result = await browserLogin({
    runtime,
    findBrowserImpl: async () => "/fake/chrome",
    verifyToken: async (token) => {
      verifiedTokens.push(token)
      return { ok: true }
    },
  })

  assert.equal(result.type, "success")
  assert.equal(result.access, "fake-console-token-0001")
  assert.equal(Object.hasOwn(result, "key"), false)
  assert.equal(Object.hasOwn(result, "accountId"), false)
  assert.deepEqual(verifiedTokens, ["fake-console-token-0001"])
  assert.equal(runtime.state.launches.length, 1)
  assert.equal(runtime.state.launches[0].url, SHADOWBOT_CONSOLE_LOGIN_URL)
  assert.ok(basename(runtime.state.launches[0].profileDirectory).startsWith(BROWSER_PROFILE_PREFIX))
  assert.equal(runtime.state.closeCount, 1)
  assert.equal(existsSync(runtime.state.launches[0].profileDirectory), false)
  const tokenExpression = runtime.state.expressions.find((expression) => expression.includes("localStorage.getItem"))
  for (const storageKey of SHADOWBOT_TOKEN_STORAGE_KEYS) {
    assert.match(tokenExpression, new RegExp(`"${storageKey}"`, "u"))
  }
})

test("browserLogin 去掉 Bearer 前缀，并逐个尝试多个 localStorage 值", async () => {
  const runtime = createFakeRuntime({ storageSequence: [["Bearer expired-token-0002", "fake-console-token-0002"]] })
  const verificationOrder = []
  const result = await browserLogin({
    runtime,
    findBrowserImpl: async () => "/fake/chrome",
    verifyToken: async (token) => {
      verificationOrder.push(token)
      return token === "fake-console-token-0002" ? { ok: true } : { ok: false, message: "已过期" }
    },
  })
  assert.equal(result.type, "success")
  assert.equal(result.access, "fake-console-token-0002")
  assert.deepEqual(verificationOrder, ["expired-token-0002", "fake-console-token-0002"])
})

test("browserLogin 容忍尚未打开的页面，等页面出现后继续读 token", async () => {
  const runtime = createFakeRuntime({ storageSequence: [["fake-console-token-0003"]], connectNullTimes: 2 })
  const result = await browserLogin({
    runtime,
    findBrowserImpl: async () => "/fake/chrome",
    timeoutMs: 1000,
    pollIntervalMs: 10,
  })
  assert.equal(result.type, "success")
  assert.equal(result.access, "fake-console-token-0003")
})

test("没有浏览器时明确失败且不启动任何进程", async () => {
  const runtime = createFakeRuntime()
  const result = await browserLogin({ runtime, findBrowserImpl: async () => "" })
  assert.equal(result.type, "failed")
  assert.match(result.error, /没有找到 Chromium 内核浏览器/u)
  assert.match(result.error, new RegExp(BROWSER_ENV, "u"))
  assert.equal(runtime.state.launches.length, 0)
  assert.equal(runtime.state.closeCount, 0)
})

test("等待登录超时时失败、关闭进程并删除临时 profile", async () => {
  const runtime = createFakeRuntime({ storageSequence: [[""]] })
  const result = await browserLogin({
    runtime,
    findBrowserImpl: async () => "/fake/chrome",
    timeoutMs: 80,
    pollIntervalMs: 10,
  })
  assert.equal(result.type, "failed")
  assert.match(result.error, /等待登录超时/u)
  assert.equal(runtime.state.closeCount, 1)
  assert.equal(existsSync(runtime.state.launches[0].profileDirectory), false)
})

test("云端校验永久失败时失败并带出校验错误，同一个 token 只校验一次", async () => {
  const runtime = createFakeRuntime({ storageSequence: [["fake-console-token-0004"]] })
  let verificationCount = 0
  const result = await browserLogin({
    runtime,
    findBrowserImpl: async () => "/fake/chrome",
    timeoutMs: 90,
    pollIntervalMs: 10,
    verifyToken: async () => {
      verificationCount += 1
      return { ok: false, retryable: false, message: "token 已过期" }
    },
  })
  assert.equal(result.type, "failed")
  assert.match(result.error, /token 已过期/u)
  assert.equal(verificationCount, 1)
  assert.equal(runtime.state.closeCount, 1)
  assert.equal(existsSync(runtime.state.launches[0].profileDirectory), false)
})

test("云端校验暂时失败时不算永久无效", async () => {
  const runtime = createFakeRuntime({ storageSequence: [["fake-console-token-0005"]] })
  const result = await browserLogin({
    runtime,
    findBrowserImpl: async () => "/fake/chrome",
    timeoutMs: 60,
    pollIntervalMs: 10,
    verifyToken: async () => ({ ok: false, retryable: true, message: "连不上云端" }),
  })
  assert.equal(result.type, "failed")
  assert.match(result.error, /连不上云端/u)
})

test("临时 profile 删除失败时返回警告与路径，不静默", async (testContext) => {
  const runtime = createFakeRuntime({ storageSequence: [["fake-console-token-0006"]] })
  const result = await browserLogin({
    runtime,
    findBrowserImpl: async () => "/fake/chrome",
    removeProfileImpl: async () => ({ removed: false, error: "EBUSY" }),
  })
  testContext.after(() => rmSync(runtime.state.launches[0].profileDirectory, { recursive: true, force: true }))
  assert.equal(result.type, "success")
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0], /删除失败/u)
  assert.match(result.warnings[0], /magpie-shadowbot-/u)
})

test("浏览器启动失败时返回结构化失败并删除临时 profile", async () => {
  const runtime = createFakeRuntime({ launchError: "浏览器未能启动" })
  const result = await browserLogin({ runtime, findBrowserImpl: async () => "/fake/chrome" })
  assert.equal(result.type, "failed")
  assert.match(result.error, /浏览器未能启动/u)
  assert.equal(runtime.state.launches.length, 1)
  assert.equal(existsSync(runtime.state.launches[0].profileDirectory), false)
})

test("浏览器登录被取消时返回结构化失败且不启动浏览器", async () => {
  const runtime = createFakeRuntime({ storageSequence: [[""]] })
  const controller = new AbortController()
  controller.abort()
  const result = await browserLogin({
    runtime,
    findBrowserImpl: async () => "/fake/chrome",
    signal: controller.signal,
  })
  assert.equal(result.type, "failed")
  assert.match(result.error, /已取消/u)
  assert.equal(runtime.state.launches.length, 0)
})

test("登录卡片没有注册入口时自动补出注册链接，并带出警告", async () => {
  const runtime = createFakeRuntime({ storageSequence: [["fake-console-token-0007"]], registerEntryResult: "injected" })
  const result = await browserLogin({ runtime, findBrowserImpl: async () => "/fake/chrome" })
  assert.equal(result.type, "success")
  const registerExpressions = runtime.state.expressions.filter((expression) => expression.includes("xybot-sso-login"))
  assert.ok(registerExpressions.length > 0)
  assert.match(registerExpressions[0], /xybot-sso-login-logon/u)
  assert.match(registerExpressions[0], /还没账号/u)
  assert.match(registerExpressions[0], /www\.yingdao\.com\/register/u)
  assert.match(registerExpressions[0], /url_name/u)
  assert.ok(result.warnings.some((warningText) => warningText.includes(SHADOWBOT_REGISTER_BASE_URL)))
})

test("登录卡片本来就有注册入口时不再插一次，也不产生警告", async () => {
  const runtime = createFakeRuntime({ storageSequence: [["fake-console-token-0008"]], registerEntryResult: "present" })
  const result = await browserLogin({ runtime, findBrowserImpl: async () => "/fake/chrome" })
  assert.equal(result.type, "success")
  assert.equal(result.warnings, undefined)
})

test("本地存储没有 token 时回落到 cookie 里的 token", async () => {
  const runtime = createFakeRuntime({
    storageSequence: [[""]],
    cookieTokens: [
      { name: "umi_locale", value: "zh-CN" },
      { name: "token", value: "fake-cookie-token-0009" },
    ],
  })
  const verifiedTokens = []
  const result = await browserLogin({
    runtime,
    findBrowserImpl: async () => "/fake/chrome",
    verifyToken: async (token) => {
      verifiedTokens.push(token)
      return { ok: true }
    },
  })
  assert.equal(result.type, "success")
  assert.equal(result.access, "fake-cookie-token-0009")
  assert.deepEqual(verifiedTokens, ["fake-cookie-token-0009"])
  assert.ok(runtime.state.cookieQueries > 0)
})

test("注册链接指向官网注册页并带 url_name 回跳参数", () => {
  assert.equal(SHADOWBOT_REGISTER_BASE_URL, "https://www.yingdao.com/register")
  assert.match(SHADOWBOT_REGISTER_URL, /^https:\/\/www\.yingdao\.com\/register\?url_name=/u)
  assert.ok(SHADOWBOT_REGISTER_URL.includes(encodeURIComponent(SHADOWBOT_CONSOLE_LOGIN_URL)))
})

test("启动阶段取消会关闭子进程，不泄漏 Chromium", async (testContext) => {
  const profileDirectory = mkdtempSync(join(tmpdir(), BROWSER_PROFILE_PREFIX))
  testContext.after(() => rmSync(profileDirectory, { recursive: true, force: true }))
  const fakeChild = {
    pid: 4242,
    exitCode: null,
    signalCode: null,
    killCount: 0,
    exitHandlers: [],
    once(eventName, handler) {
      if (eventName === "exit") this.exitHandlers.push(handler)
    },
    kill() {
      this.killCount += 1
      this.exitCode = 0
      for (const exitHandler of this.exitHandlers) exitHandler()
      return true
    },
  }
  const runtime = createChromiumRuntime({ spawnImpl: () => fakeChild, exists: () => false, platformName: "linux" })
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 30)
  await assert.rejects(
    () =>
      runtime.launch({
        executablePath: "/fake/chrome",
        profileDirectory,
        url: SHADOWBOT_CONSOLE_LOGIN_URL,
        signal: controller.signal,
      }),
    /浏览器登录已取消|aborted/u,
  )
  assert.ok(fakeChild.killCount > 0)
  assert.equal(fakeChild.exitCode, 0)
})

test("启动阶段读 DevToolsActivePort 异常也会关闭子进程", async (testContext) => {
  const profileDirectory = mkdtempSync(join(tmpdir(), BROWSER_PROFILE_PREFIX))
  testContext.after(() => rmSync(profileDirectory, { recursive: true, force: true }))
  const fakeChild = {
    pid: 4243,
    exitCode: null,
    signalCode: null,
    killCount: 0,
    exitHandlers: [],
    once(eventName, handler) {
      if (eventName === "exit") this.exitHandlers.push(handler)
    },
    kill() {
      this.killCount += 1
      this.exitCode = 0
      for (const exitHandler of this.exitHandlers) exitHandler()
      return true
    },
  }
  const runtime = createChromiumRuntime({ spawnImpl: () => fakeChild, exists: () => true, platformName: "linux" })
  await assert.rejects(
    () =>
      runtime.launch({
        executablePath: "/fake/chrome",
        profileDirectory,
        url: SHADOWBOT_CONSOLE_LOGIN_URL,
      }),
    /ENOENT/u,
  )
  assert.ok(fakeChild.killCount > 0)
})

test("浏览器候选覆盖 Windows 常见 Chromium 内核与三大平台", () => {
  const windowsCandidates = chromiumBrowserCandidates("win32", {
    LOCALAPPDATA: "X:\\AppData\\Local",
    APPDATA: "X:\\AppData\\Roaming",
    PROGRAMFILES: "X:\\Program Files",
    "PROGRAMFILES(X86)": "X:\\Program Files (x86)",
  })
  assert.ok(windowsCandidates.some((candidatePath) => candidatePath.endsWith("chrome.exe")))
  assert.ok(windowsCandidates.some((candidatePath) => candidatePath.endsWith("msedge.exe")))
  assert.ok(windowsCandidates.some((candidatePath) => candidatePath.endsWith("360ChromeX.exe")))
  assert.ok(windowsCandidates.some((candidatePath) => candidatePath.endsWith("QQBrowser.exe")))
  assert.ok(windowsCandidates.some((candidatePath) => candidatePath.endsWith("brave.exe")))
  assert.ok(windowsCandidates.some((candidatePath) => candidatePath.endsWith("vivaldi.exe")))
  assert.ok(windowsCandidates.some((candidatePath) => candidatePath.endsWith("opera.exe")))

  assert.ok(chromiumBrowserCandidates("darwin", {}).some((candidatePath) => candidatePath.includes("Google Chrome.app")))
  assert.ok(chromiumBrowserCandidates("darwin", {}).some((candidatePath) => candidatePath.includes("Microsoft Edge.app")))
  assert.ok(chromiumBrowserCandidates("linux", {}).some((candidatePath) => candidatePath.includes("chromium")))
  assert.ok(chromiumBrowserCandidates("linux", {}).some((candidatePath) => candidatePath.includes("microsoft-edge")))
})

test("findChromiumBrowser 优先使用 SHADOWBOT_BROWSER 指定的路径", async () => {
  const overridePath = "/custom/chromium"
  const environment = { [BROWSER_ENV]: overridePath }
  assert.equal(chromiumBrowserCandidates("linux", environment)[0], overridePath)
  assert.equal(
    await findChromiumBrowser({
      platformName: "linux",
      environment,
      exists: (candidatePath) => candidatePath === overridePath,
    }),
    overridePath,
  )
  assert.equal(await findChromiumBrowser({ platformName: "linux", environment: {}, exists: () => false }), "")
})

function createLauncherChild(processId) {
  const exitHandlers = []
  return {
    pid: processId,
    exitCode: null,
    signalCode: null,
    once(eventName, handler) {
      if (eventName === "exit") exitHandlers.push(handler)
    },
    emitExit(exitCode) {
      this.exitCode = exitCode
      for (const exitHandler of [...exitHandlers]) exitHandler(exitCode, null)
    },
    kill() {
      this.emitExit(0)
      return true
    },
  }
}

test("启动器退出后调试端口就绪仍算启动成功", async (testContext) => {
  const profileDirectory = mkdtempSync(join(tmpdir(), BROWSER_PROFILE_PREFIX))
  testContext.after(() => rmSync(profileDirectory, { recursive: true, force: true }))
  const launcherChild = createLauncherChild(4251)
  const spawnImpl = () => {
    queueMicrotask(() => {
      launcherChild.emitExit(0)
      writeFileSync(join(profileDirectory, "DevToolsActivePort"), "9333\n/devtools/browser/fake\n")
    })
    return launcherChild
  }
  const runtime = createChromiumRuntime({ spawnImpl, platformName: "linux", preparePage: idlePreparePage })
  const session = await runtime.launch({
    executablePath: "/fake/chrome",
    profileDirectory,
    url: SHADOWBOT_CONSOLE_LOGIN_URL,
  })
  assert.equal(session.port, 9333)
  await session.close()
})

test("启动器退出且端口始终没有出现时，先等 1.5 秒确认再失败", async (testContext) => {
  const profileDirectory = mkdtempSync(join(tmpdir(), BROWSER_PROFILE_PREFIX))
  testContext.after(() => rmSync(profileDirectory, { recursive: true, force: true }))
  const launcherChild = createLauncherChild(4252)
  const spawnImpl = () => {
    queueMicrotask(() => launcherChild.emitExit(3))
    return launcherChild
  }
  const runtime = createChromiumRuntime({ spawnImpl, platformName: "linux" })
  const startedAt = Date.now()
  await assert.rejects(
    () => runtime.launch({ executablePath: "/fake/chrome", profileDirectory, url: SHADOWBOT_CONSOLE_LOGIN_URL }),
    /浏览器启动后立即退出/u,
  )
  assert.ok(Date.now() - startedAt >= 1400, "退出码不是失败信号：必须先等 1.5 秒确认调试端口")
})

test("isAlive 只看调试端口，不看启动器退出码", async (testContext) => {
  const profileDirectory = mkdtempSync(join(tmpdir(), BROWSER_PROFILE_PREFIX))
  testContext.after(() => rmSync(profileDirectory, { recursive: true, force: true }))
  const launcherChild = createLauncherChild(4253)
  const spawnImpl = () => {
    writeFileSync(join(profileDirectory, "DevToolsActivePort"), "9334\n/devtools/browser/fake\n")
    queueMicrotask(() => launcherChild.emitExit(0))
    return launcherChild
  }
  const aliveRuntime = createChromiumRuntime({
    spawnImpl,
    platformName: "linux",
    preparePage: idlePreparePage,
    fetchDebug: async () => new Response("{}", { status: 200 }),
  })
  const aliveSession = await aliveRuntime.launch({
    executablePath: "/fake/chrome",
    profileDirectory,
    url: SHADOWBOT_CONSOLE_LOGIN_URL,
  })
  assert.equal(await aliveSession.isAlive(), true)
  await aliveSession.close()

  const deadRuntime = createChromiumRuntime({
    spawnImpl,
    platformName: "linux",
    preparePage: idlePreparePage,
    fetchDebug: async () => {
      throw new Error("connect refused")
    },
  })
  const deadSession = await deadRuntime.launch({
    executablePath: "/fake/chrome",
    profileDirectory,
    url: SHADOWBOT_CONSOLE_LOGIN_URL,
  })
  assert.equal(await deadSession.isAlive(), false)
  await deadSession.close()
})

test("调试端口连续不可达时按浏览器已关闭结束登录", async () => {
  const runtime = {
    async launch({ profileDirectory }) {
      return {
        port: 9222,
        isAlive: async () => false,
        async close() {
          rmSync(profileDirectory, { recursive: true, force: true })
        },
      }
    },
    async connectPage() {
      return null
    },
  }
  const result = await browserLogin({
    runtime,
    findBrowserImpl: async () => "/fake/chrome",
    timeoutMs: 300,
    pollIntervalMs: 10,
  })
  assert.equal(result.type, "failed")
  assert.match(result.error, /浏览器已关闭/u)
})

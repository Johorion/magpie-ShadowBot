import { execFile, spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { findChromiumBrowser as findInstalledChromiumBrowser, prepareBrowserPage } from "./browser-runtime.mjs"
import { isTokenShaped, normalizeShadowBotToken } from "./credential.mjs"

export const SHADOWBOT_CONSOLE_LOGIN_URL = "https://rpa-client.yingdao.com/login"
export const SHADOWBOT_REGISTER_BASE_URL = "https://www.yingdao.com/register"
export const SHADOWBOT_REGISTER_URL = `${SHADOWBOT_REGISTER_BASE_URL}?url_name=${encodeURIComponent(SHADOWBOT_CONSOLE_LOGIN_URL)}`
export const SHADOWBOT_TOKEN_STORAGE_KEYS = Object.freeze(["ACCESS_TOKEN", "accessToken", "access_token", "token"])
export const SHADOWBOT_COOKIE_TOKEN_NAMES = Object.freeze(["token", "ACCESS_TOKEN", "accessToken", "access_token"])
export const SHADOWBOT_COOKIE_ORIGINS = Object.freeze([
  "https://www.yingdao.com",
  "https://rpa-client.yingdao.com",
  "https://yingdao.com",
])
export const REGISTER_LINK_ATTRIBUTE = "data-magpie-register"
const BROWSER_LOGIN_TIMEOUT_MS = 5 * 60 * 1000
const BROWSER_POLL_INTERVAL_MS = 1500
const BROWSER_START_TIMEOUT_MS = 15 * 1000
const BROWSER_DEBUG_TIMEOUT_MS = 5 * 1000
const LAUNCHER_EXIT_GRACE_MS = 1500
const DEBUG_PROBE_MISS_LIMIT = 2
export const BROWSER_ENV = "SHADOWBOT_BROWSER"
export const BROWSER_PROFILE_PREFIX = "magpie-shadowbot-"

const CONSOLE_TOKEN_EXPRESSION = [
  "(() => {",
  "const values = [];",
  `for (const storageKey of ${JSON.stringify(SHADOWBOT_TOKEN_STORAGE_KEYS)}) {`,
  "const storedValue = localStorage.getItem(storageKey);",
  "if (storedValue) values.push(storedValue)",
  "}",
  "return JSON.stringify(values)",
  "})()",
].join("; ")

const REGISTER_ENTRY_EXPRESSION = [
  "(() => {",
  "const card = document.querySelector('.xybot-sso-login')",
  "if (!card) return ''",
  `if (card.querySelector('[${REGISTER_LINK_ATTRIBUTE}]')) return 'present'`,
  "const host = card.querySelector('.xybot-sso-login-logon')",
  "if (!host) return ''",
  "const welcomeText = document.createTextNode('还没账号？')",
  "const registerLink = document.createElement('span')",
  "registerLink.className = 'logon'",
  `registerLink.setAttribute('${REGISTER_LINK_ATTRIBUTE}', '1')`,
  "registerLink.textContent = '注册'",
  `registerLink.addEventListener('click', () => window.open(${JSON.stringify(SHADOWBOT_REGISTER_URL)}, '_blank'))`,
  "host.replaceChildren(welcomeText, registerLink)",
  "return 'injected'",
  "})()",
].join("; ")

const WINDOWS_REGISTRY_EXECUTABLES = ["chrome.exe", "msedge.exe", "360ChromeX.exe", "QQBrowser.exe"]
const REGISTRY_QUERY_TIMEOUT_MS = 1500
const REGISTRY_CACHE_TTL_MS = 10 * 60 * 1000
const VERIFICATION_RETRY_DELAY_MS = 5000

let registryPathCache = { checkedAt: 0, executablePath: "" }

function windowsBrowserPaths(environment) {
  const localAppData = environment?.LOCALAPPDATA || ""
  const roamingAppData = environment?.APPDATA || ""
  const programFiles = environment?.PROGRAMFILES || "C:\\Program Files"
  const programFilesX86 = environment?.["PROGRAMFILES(X86)"] || environment?.["ProgramFiles(x86)"] || "C:\\Program Files (x86)"
  const underRoot = (rootPath, pathParts) => (rootPath ? join(rootPath, ...pathParts) : "")
  return [
    underRoot(programFiles, ["Google", "Chrome", "Application", "chrome.exe"]),
    underRoot(programFilesX86, ["Google", "Chrome", "Application", "chrome.exe"]),
    underRoot(localAppData, ["Google", "Chrome", "Application", "chrome.exe"]),
    underRoot(localAppData, ["Chromium", "Application", "chrome.exe"]),
    underRoot(programFiles, ["Chromium", "Application", "chrome.exe"]),
    underRoot(programFiles, ["Microsoft", "Edge", "Application", "msedge.exe"]),
    underRoot(programFilesX86, ["Microsoft", "Edge", "Application", "msedge.exe"]),
    underRoot(localAppData, ["Microsoft", "Edge", "Application", "msedge.exe"]),
    underRoot(programFiles, ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"]),
    underRoot(localAppData, ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"]),
    underRoot(localAppData, ["Vivaldi", "Application", "vivaldi.exe"]),
    underRoot(localAppData, ["Programs", "Opera", "opera.exe"]),
    underRoot(localAppData, ["360ChromeX", "Chrome", "Application", "360ChromeX.exe"]),
    underRoot(localAppData, ["360Chrome", "Chrome", "Application", "360chrome.exe"]),
    underRoot(programFiles, ["360Chrome", "Chrome", "Application", "360chrome.exe"]),
    underRoot(programFilesX86, ["360Chrome", "Chrome", "Application", "360chrome.exe"]),
    underRoot(roamingAppData, ["secoresdk", "360se6", "Application", "360se.exe"]),
    underRoot(localAppData, ["360se", "Application", "360se.exe"]),
    underRoot(localAppData, ["Tencent", "QQBrowser", "Application", "QQBrowser.exe"]),
    underRoot(programFiles, ["Tencent", "QQBrowser", "QQBrowser.exe"]),
    underRoot(programFilesX86, ["Tencent", "QQBrowser", "QQBrowser.exe"]),
    underRoot(localAppData, ["SogouExplorer", "SogouExplorer.exe"]),
    underRoot(localAppData, ["2345Explorer", "2345Explorer.exe"]),
    underRoot(localAppData, ["liebao", "liebao.exe"]),
    underRoot(localAppData, ["UCBrowser", "Application", "UCBrowser.exe"]),
    underRoot(localAppData, ["Quark", "Quark.exe"]),
    underRoot(localAppData, ["Yandex", "YandexBrowser", "Application", "browser.exe"]),
  ].filter(Boolean)
}

export function chromiumBrowserCandidates(platformName = process.platform, environment = process.env) {
  const candidates = []
  const browserOverride = String(environment?.[BROWSER_ENV] || "").trim()
  if (browserOverride) candidates.push(browserOverride)

  if (platformName === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi",
      "/Applications/Opera.app/Contents/MacOS/Opera",
    )
  } else if (platformName === "win32") {
    candidates.push(...windowsBrowserPaths(environment))
  } else {
    candidates.push(
      "/usr/bin/google-chrome-stable",
      "/usr/bin/google-chrome",
      "/opt/google/chrome/chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
      "/usr/bin/microsoft-edge",
      "/usr/bin/microsoft-edge-stable",
      "/usr/bin/brave-browser",
      "/usr/bin/vivaldi",
      "/usr/bin/opera",
    )
  }
  return [...new Set(candidates)]
}

function runExecutable(executablePath, executableArguments, { timeout }) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      executablePath,
      executableArguments,
      { encoding: "utf8", timeout, windowsHide: true },
      (error, stdoutValue) => {
        if (error) rejectPromise(error)
        else resolvePromise(String(stdoutValue ?? ""))
      },
    )
  })
}

async function windowsRegistryBrowserPath({ exists = existsSync } = {}) {
  const registryPath = join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe")
  const queries = []
  for (const executableName of WINDOWS_REGISTRY_EXECUTABLES) {
    for (const registryRoot of ["HKCU", "HKLM"]) {
      for (const registryTail of [
        `SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${executableName}`,
        `SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${executableName}`,
      ]) {
        queries.push(`${registryRoot}\\${registryTail}`)
      }
    }
  }
  const queryResults = await Promise.allSettled(
    queries.map((registryKey) =>
      runExecutable(registryPath, ["query", registryKey, "/ve"], { timeout: REGISTRY_QUERY_TIMEOUT_MS }),
    ),
  )
  for (const queryResult of queryResults) {
    if (queryResult.status !== "fulfilled") continue
    const pathMatch = /REG_SZ\s+(.+?)\s*$/mu.exec(queryResult.value)
    const executablePath = pathMatch?.[1]?.trim().replace(/^"|"$/gu, "")
    if (executablePath && exists(executablePath)) return executablePath
  }
  return ""
}

export async function findChromiumBrowser({
  platformName = process.platform,
  environment = process.env,
  exists = existsSync,
  registryLookup = windowsRegistryBrowserPath,
} = {}) {
  if (environment === process.env) {
    const installedBrowser = findInstalledChromiumBrowser({
      platform: platformName,
      env: environment,
      overridePath: environment?.[BROWSER_ENV],
    })
    if (installedBrowser) return installedBrowser
  }
  const foundCandidate = chromiumBrowserCandidates(platformName, environment).find((candidatePath) => exists(candidatePath))
  if (foundCandidate) return foundCandidate
  if (platformName !== "win32") return ""
  if (registryPathCache.checkedAt && Date.now() - registryPathCache.checkedAt < REGISTRY_CACHE_TTL_MS) {
    return registryPathCache.executablePath
  }
  const executablePath = await registryLookup({ exists })
  registryPathCache = { checkedAt: Date.now(), executablePath }
  return executablePath
}

function abortableSleep(milliseconds, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(signal.reason instanceof Error ? signal.reason : new Error("浏览器登录已取消"))
      return
    }
    const abortHandler = () => {
      clearTimeout(timer)
      rejectPromise(signal?.reason instanceof Error ? signal.reason : new Error("浏览器登录已取消"))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", abortHandler)
      resolvePromise()
    }, Math.max(0, milliseconds))
    signal?.addEventListener?.("abort", abortHandler, { once: true })
  })
}

function waitForChildExit(childProcess, timeoutMs) {
  if (childProcess.exitCode !== null || childProcess.signalCode !== null) return Promise.resolve()
  return new Promise((resolvePromise) => {
    const timer = setTimeout(() => {
      try { childProcess.kill("SIGKILL") } catch {}
      resolvePromise()
    }, timeoutMs)
    childProcess.once("exit", () => {
      clearTimeout(timer)
      resolvePromise()
    })
    childProcess.once("close", () => {
      clearTimeout(timer)
      resolvePromise()
    })
  })
}

async function removeDirectoryWithRetry(directoryPath) {
  let lastError = null
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      rmSync(directoryPath, { recursive: true, force: true })
      return { removed: true }
    } catch (error) {
      lastError = error
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 300 * (attempt + 1)))
    }
  }
  return { removed: false, error: String(lastError?.message || lastError) }
}

function connectDebugSocket(webSocketUrl, { signal, timeoutMs = BROWSER_DEBUG_TIMEOUT_MS } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (typeof WebSocket !== "function") {
      rejectPromise(new Error("当前 Node 运行时没有内置 WebSocket，浏览器登录不可用（需要 Node 22 及以上）"))
      return
    }
    const debugSocket = new WebSocket(webSocketUrl)
    const pendingCommands = new Map()
    let nextCommandId = 1
    let connectionFinished = false

    function finishConnection(error) {
      if (connectionFinished) return
      connectionFinished = true
      clearTimeout(connectTimer)
      signal?.removeEventListener?.("abort", handleAbort)
      const failure = error instanceof Error ? error : new Error(String(error))
      for (const pendingCommand of pendingCommands.values()) {
        clearTimeout(pendingCommand.timer)
        pendingCommand.reject(failure)
      }
      pendingCommands.clear()
      try { debugSocket.close() } catch {}
      rejectPromise(failure)
    }

    function handleAbort() {
      finishConnection(signal?.reason instanceof Error ? signal.reason : new Error("浏览器登录已取消"))
    }

    const connectTimer = setTimeout(() => finishConnection(new Error("连接浏览器调试端口超时")), timeoutMs)
    if (signal?.aborted) {
      handleAbort()
      return
    }
    signal?.addEventListener?.("abort", handleAbort, { once: true })

    debugSocket.onopen = () => {
      clearTimeout(connectTimer)
      resolvePromise({
        send(methodName, params) {
          if (connectionFinished) return Promise.reject(new Error("浏览器调试连接已关闭"))
          const commandId = nextCommandId
          nextCommandId += 1
          return new Promise((resolveCommand, rejectCommand) => {
            const commandTimer = setTimeout(() => {
              pendingCommands.delete(commandId)
              rejectCommand(new Error(`浏览器调试命令超时：${methodName}`))
            }, timeoutMs)
            pendingCommands.set(commandId, { resolve: resolveCommand, reject: rejectCommand, timer: commandTimer })
            try {
              debugSocket.send(JSON.stringify({ id: commandId, method: methodName, params: params ?? {} }))
            } catch (error) {
              clearTimeout(commandTimer)
              pendingCommands.delete(commandId)
              rejectCommand(error)
            }
          })
        },
        close() {
          finishConnection(new Error("浏览器调试连接已关闭"))
        },
      })
    }
    debugSocket.onmessage = (messageEvent) => {
      let messagePayload = null
      try {
        messagePayload = JSON.parse(typeof messageEvent.data === "string" ? messageEvent.data : String(messageEvent.data))
      } catch {
        return
      }
      const pendingCommand = messagePayload?.id ? pendingCommands.get(messagePayload.id) : null
      if (!pendingCommand) return
      clearTimeout(pendingCommand.timer)
      pendingCommands.delete(messagePayload.id)
      if (messagePayload.error) pendingCommand.reject(new Error(messagePayload.error.message || "浏览器调试命令失败"))
      else pendingCommand.resolve(messagePayload.result)
    }
    debugSocket.onerror = () => finishConnection(new Error("连不上浏览器的调试端口"))
    debugSocket.onclose = () => finishConnection(new Error("浏览器调试连接已关闭"))
  })
}

async function fetchDebugTargets(port, { fetchDebug = fetch, signal, timeoutMs = BROWSER_DEBUG_TIMEOUT_MS } = {}) {
  const requestSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs)
  const debugResponse = await fetchDebug(`http://127.0.0.1:${port}/json/list`, { signal: requestSignal })
  if (!debugResponse.ok) return []
  const targetList = await debugResponse.json()
  return Array.isArray(targetList) ? targetList : []
}

async function debugEndpointAlive(port, { fetchDebug = fetch, timeoutMs = BROWSER_DEBUG_TIMEOUT_MS } = {}) {
  if (!Number.isFinite(port) || port <= 0) return false
  try {
    const debugResponse = await fetchDebug(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    return debugResponse.ok
  } catch {
    return false
  }
}

export function createChromiumRuntime({ spawnImpl = spawn, fetchDebug = fetch, exists = existsSync, platformName = process.platform, preparePage = prepareBrowserPage } = {}) {
  return {
    async launch({ executablePath, profileDirectory, url, timeoutMs = BROWSER_START_TIMEOUT_MS, signal }) {
      const browserArguments = [
        `--user-data-dir=${profileDirectory}`,
        "--remote-debugging-port=0",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-features=Translate",
        "--exclude-switches=enable-automation",
        "--no-proxy-server",
        "--disable-popup-blocking",
        url,
      ]
      const portFilePath = join(profileDirectory, "DevToolsActivePort")
      const childProcess = spawnImpl(executablePath, browserArguments, { stdio: "ignore" })
      let spawnFailure = null
      let closeRequested = false
      let stealthPage = null
      const launcherExit = { at: 0, code: null }
      childProcess.once("error", (error) => {
        spawnFailure ||= error
      })
      childProcess.once("exit", (exitCode, exitSignal) => {
        if (!launcherExit.at) launcherExit.at = Date.now()
        launcherExit.code = exitCode ?? exitSignal ?? "unknown"
      })

      async function close() {
        if (closeRequested) return
        closeRequested = true
        try { stealthPage?.close() } catch {}
        if (platformName === "win32" && childProcess.pid && childProcess.exitCode === null) {
          const taskkillPath = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe")
          try {
            await runExecutable(taskkillPath, ["/pid", String(childProcess.pid), "/t", "/f"], { timeout: 5000 })
          } catch {}
        }
        try { childProcess.kill("SIGTERM") } catch {}
        await waitForChildExit(childProcess, 5000)
      }

      let started = false
      try {
        const startDeadline = Date.now() + timeoutMs
        while (Date.now() < startDeadline) {
          if (spawnFailure) throw spawnFailure
          if (exists(portFilePath)) {
            const debugPort = Number(readFileSync(portFilePath, "utf8").split(/\r?\n/u)[0])
            if (Number.isFinite(debugPort) && debugPort > 0) {
              started = true
              stealthPage = await preparePage({
                port: debugPort,
                url,
                timeoutMs: Math.min(15_000, Math.max(250, startDeadline - Date.now())),
                signal,
              }).catch(() => null)
              return {
                port: debugPort,
                close,
                isAlive: () => !closeRequested && debugEndpointAlive(debugPort, { fetchDebug }),
              }
            }
          }
          if (launcherExit.at && Date.now() - launcherExit.at >= LAUNCHER_EXIT_GRACE_MS) {
            throw new Error(
              `浏览器启动后立即退出（退出码 ${launcherExit.code}），调试端口没有出现：请关掉刚弹出的浏览器窗口后重试，或改用「从本机导入」`,
            )
          }
          await abortableSleep(200, signal)
        }
        throw new Error("浏览器没有打开调试端口")
      } finally {
        if (!started) await close()
      }
    },

    async connectPage({ port, pageHost = "yingdao.com", pagePathIncludes = "", signal, timeoutMs = BROWSER_DEBUG_TIMEOUT_MS }) {
      const targetList = await fetchDebugTargets(port, { fetchDebug, signal, timeoutMs })
      const pageTargets = targetList.filter((target) => target?.type === "page" && target.webSocketDebuggerUrl)
      const matchingHostTargets = pageTargets.filter((target) => String(target.url || "").includes(pageHost))
      const pageTarget =
        (pagePathIncludes
          ? matchingHostTargets.find((target) => String(target.url || "").includes(pagePathIncludes))
          : null) ||
        matchingHostTargets[0] ||
        pageTargets[0]
      if (!pageTarget) return null
      const debugClient = await connectDebugSocket(pageTarget.webSocketDebuggerUrl, { signal, timeoutMs })
      return {
        async evaluate(expression) {
          const evaluated = await debugClient.send("Runtime.evaluate", {
            expression,
            returnByValue: true,
            awaitPromise: false,
          })
          if (evaluated?.exceptionDetails) return ""
          const resultValue = evaluated?.result?.value
          return typeof resultValue === "string" ? resultValue : ""
        },
        async cookies() {
          try {
            const cookieResult = await debugClient.send("Network.getCookies", { urls: [...SHADOWBOT_COOKIE_ORIGINS] })
            return Array.isArray(cookieResult?.cookies) ? cookieResult.cookies : []
          } catch {
            return []
          }
        },
        close() {
          debugClient.close()
        },
      }
    },
  }
}

function tokensFromConsoleValue(rawValue) {
  const textValue = String(rawValue ?? "").trim()
  if (!textValue) return []
  let storedValues = [textValue]
  try {
    const parsedValue = JSON.parse(textValue)
    if (Array.isArray(parsedValue)) storedValues = parsedValue
  } catch {}
  const tokens = []
  for (const storedValue of storedValues) {
    const token = normalizeShadowBotToken(storedValue)
    if (isTokenShaped(token) && !tokens.includes(token)) tokens.push(token)
  }
  return tokens
}

function tokensFromCookieList(cookieList) {
  const tokens = []
  for (const cookieRecord of Array.isArray(cookieList) ? cookieList : []) {
    if (!cookieRecord || !SHADOWBOT_COOKIE_TOKEN_NAMES.includes(String(cookieRecord.name || ""))) continue
    const token = normalizeShadowBotToken(cookieRecord.value)
    if (isTokenShaped(token) && !tokens.includes(token)) tokens.push(token)
  }
  return tokens
}

async function readConsoleTokens({ port, runtime, signal, timeoutMs }) {
  const tokens = []
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let consolePage = null
    try {
      consolePage = await runtime.connectPage({
        port,
        pageHost: "yingdao.com",
        pagePathIncludes: "/login",
        signal,
        timeoutMs,
      })
      if (!consolePage) return tokens
      const storedValue = await consolePage.evaluate(CONSOLE_TOKEN_EXPRESSION)
      for (const token of tokensFromConsoleValue(storedValue)) if (!tokens.includes(token)) tokens.push(token)
      if (typeof consolePage.cookies === "function") {
        for (const token of tokensFromCookieList(await consolePage.cookies())) if (!tokens.includes(token)) tokens.push(token)
      }
      return tokens
    } catch (error) {
      if (signal?.aborted) throw error
      const isLastAttempt = attempt === 2
      if (isLastAttempt) return tokens
      await abortableSleep(400, signal)
    } finally {
      try { consolePage?.close?.() } catch {}
    }
  }
  return tokens
}

async function ensureRegisterEntry({ port, runtime, signal, timeoutMs }) {
  let consolePage = null
  try {
    consolePage = await runtime.connectPage({
      port,
      pageHost: "yingdao.com",
      pagePathIncludes: "/login",
      signal,
      timeoutMs,
    })
    if (!consolePage) return ""
    return await consolePage.evaluate(REGISTER_ENTRY_EXPRESSION)
  } catch (error) {
    if (signal?.aborted) throw error
    return ""
  } finally {
    try { consolePage?.close?.() } catch {}
  }
}

export async function browserLogin({
  url = SHADOWBOT_CONSOLE_LOGIN_URL,
  executablePath = "",
  timeoutMs = BROWSER_LOGIN_TIMEOUT_MS,
  pollIntervalMs = BROWSER_POLL_INTERVAL_MS,
  startTimeoutMs = BROWSER_START_TIMEOUT_MS,
  debugTimeoutMs = BROWSER_DEBUG_TIMEOUT_MS,
  signal,
  environment = process.env,
  platformName = process.platform,
  findBrowserImpl = findChromiumBrowser,
  runtime = createChromiumRuntime(),
  removeProfileImpl = removeDirectoryWithRetry,
  verifyToken = async () => ({ ok: true }),
} = {}) {
  const browserExecutable = executablePath || (await findBrowserImpl({ platformName, environment }))
  if (!browserExecutable) {
    return {
      type: "failed",
      error: `没有找到 Chromium 内核浏览器（Chrome / Edge / Chromium / Brave / Vivaldi / Opera / 360 / QQ 等）。装一个，或把环境变量 ${BROWSER_ENV} 指向浏览器可执行文件。`,
    }
  }

  let loginProfileDirectory = ""
  let browserSession = null
  let loginResult = null
  const warnings = []
  try {
    if (signal?.aborted) throw new Error("浏览器登录已取消")
    loginProfileDirectory = mkdtempSync(join(tmpdir(), BROWSER_PROFILE_PREFIX))
    browserSession = await runtime.launch({
      executablePath: browserExecutable,
      profileDirectory: loginProfileDirectory,
      url,
      timeoutMs: startTimeoutMs,
      signal,
    })

    const loginDeadline = Date.now() + timeoutMs
    const rejectedTokens = new Set()
    const verificationRetryAt = new Map()
    let lastVerificationError = ""
    let registerEntryState = ""
    let registerEntryAttemptedAt = 0
    let debugProbeMisses = 0
    while (Date.now() < loginDeadline) {
      if (signal?.aborted) throw new Error("浏览器登录已取消")
      if (typeof browserSession?.isAlive === "function" && !(await browserSession.isAlive())) {
        debugProbeMisses += 1
        if (debugProbeMisses >= DEBUG_PROBE_MISS_LIMIT) {
          loginResult = { type: "failed", error: "浏览器已关闭，登录未完成" }
          break
        }
      } else {
        debugProbeMisses = 0
      }
      if (Date.now() - registerEntryAttemptedAt > (registerEntryState ? 4000 : 800)) {
        registerEntryAttemptedAt = Date.now()
        const registerEntryResult = await ensureRegisterEntry({
          port: browserSession?.port,
          runtime,
          signal,
          timeoutMs: debugTimeoutMs,
        })
        if (registerEntryResult && registerEntryResult !== registerEntryState) {
          registerEntryState = registerEntryResult
          if (registerEntryResult === "injected" && !warnings.some((warningText) => warningText.includes(SHADOWBOT_REGISTER_URL))) {
            warnings.push(`登录页原本没有注册入口，已在页面上补出「注册」链接（${SHADOWBOT_REGISTER_URL}）`)
          }
        }
      }
      const candidateTokens = await readConsoleTokens({ port: browserSession?.port, runtime, signal, timeoutMs: debugTimeoutMs })
      for (const token of candidateTokens) {
        if (rejectedTokens.has(token)) continue
        if (Date.now() < (verificationRetryAt.get(token) || 0)) continue
        try {
          const verification = await verifyToken(token, { signal })
          if (verification?.ok) {
            loginResult = { type: "success", access: token }
            break
          }
          if (verification?.retryable) {
            verificationRetryAt.set(token, Date.now() + VERIFICATION_RETRY_DELAY_MS)
            lastVerificationError = String(verification?.message || "token 校验暂时失败")
            continue
          }
          rejectedTokens.add(token)
          lastVerificationError = String(verification?.message || "token 校验失败")
        } catch (error) {
          if (signal?.aborted) throw error
          verificationRetryAt.set(token, Date.now() + VERIFICATION_RETRY_DELAY_MS)
          lastVerificationError = String(error?.message || error)
        }
      }
      if (loginResult) break
      await abortableSleep(Math.min(pollIntervalMs, Math.max(0, loginDeadline - Date.now())), signal)
    }

    if (!loginResult) {
      if (lastVerificationError) {
        loginResult = { type: "failed", error: `读到控制台 token，但云端校验没有通过：${lastVerificationError}` }
      } else {
        const timeoutDescription =
          timeoutMs >= 60_000 ? `${Math.round(timeoutMs / 60_000)} 分钟` : `${Math.max(1, Math.round(timeoutMs / 1000))} 秒`
        loginResult = {
          type: "failed",
          error: `等待登录超时（${timeoutDescription}）：请在弹出的浏览器窗口里完成 ShadowBot 控制台登录。`,
        }
      }
    }
  } catch (error) {
    loginResult = {
      type: "failed",
      error: signal?.aborted ? "浏览器登录已取消" : String(error?.message || error),
    }
  } finally {
    try {
      await browserSession?.close?.()
    } catch {}
    if (loginProfileDirectory) {
      const cleanupResult = await removeProfileImpl(loginProfileDirectory)
      if (!cleanupResult.removed) {
        warnings.push(`临时浏览器 profile 删除失败：${loginProfileDirectory}（${cleanupResult.error}）`)
      }
    }
  }
  return warnings.length > 0 ? { ...loginResult, warnings } : loginResult
}

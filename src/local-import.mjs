import { readFileSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { isTokenShaped, normalizeShadowBotToken, uniqueTokenList } from "./credential.mjs"

export const SHADOWBOT_DESKTOP_ORIGIN = "http://127.0.0.1:42500"
export const SHADOWBOT_DESKTOP_ACCOUNT_PATH = "/api/v1/account/current"
export const LOCAL_IMPORT_HINT =
  "先启动并登录 ShadowBot 桌面端，再点「从本机导入」；也可以改用「浏览器登录」。"
const DESKTOP_ACCOUNT_TIMEOUT_MS = 2500

const ACCOUNT_LABEL_FIELDS = ["displayName", "name", "userName", "email", "phone", "uuid"]
const ACCOUNT_TOKEN_FIELDS = ["accessToken", "access_token", "token", "accessKey"]
const STORED_TOKEN_PATTERN = /(?:XBOT_)?(?:ACCESS[_-]?TOKEN|token)[^A-Za-z0-9]{0,8}([A-Za-z0-9._~-]{8,})/giu
const LOG_TOKEN_PATTERN = /current token:\s*\[([^\]]+)\]/giu
const GUID_TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu
const JWT_TOKEN_PATTERN = /^ey[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/u

export function fieldIgnoreCase(record, fieldNames) {
  if (!record || typeof record !== "object") return ""
  const lowerCaseRecord = new Map(
    Object.entries(record).map(([fieldName, fieldValue]) => [fieldName.toLowerCase(), fieldValue]),
  )
  for (const fieldName of fieldNames) {
    const fieldValue = lowerCaseRecord.get(fieldName.toLowerCase())
    if (typeof fieldValue === "string" && fieldValue.trim()) return fieldValue.trim()
  }
  return ""
}

function shadowBotDataRoots(environment = process.env, platformName = process.platform) {
  const roots = []
  if (platformName === "win32") {
    if (environment?.LOCALAPPDATA) roots.push(join(environment.LOCALAPPDATA, "ShadowBot"))
    if (environment?.APPDATA) roots.push(join(environment.APPDATA, "ShadowBot"))
  } else if (platformName === "darwin") {
    roots.push(join(homedir(), "Library", "Application Support", "ShadowBot"))
  } else {
    if (environment?.XDG_CONFIG_HOME) roots.push(join(environment.XDG_CONFIG_HOME, "ShadowBot"))
    if (environment?.XDG_DATA_HOME) roots.push(join(environment.XDG_DATA_HOME, "ShadowBot"))
    roots.push(join(homedir(), ".config", "ShadowBot"))
  }
  return [...new Set(roots)]
}

export function shadowBotDataDirectories(environment = process.env, platformName = process.platform) {
  const roots = shadowBotDataRoots(environment, platformName)
  return {
    levelDbDirectories: roots.map((rootPath) => join(rootPath, "cef_main", "cache", "Local Storage", "leveldb")),
    logDirectories: roots.map((rootPath) => join(rootPath, "log")),
  }
}

function tidyStoredToken(rawToken) {
  const candidateToken = normalizeShadowBotToken(rawToken).replace(/[._~-]+$/u, "")
  const guidMatch = GUID_TOKEN_PATTERN.exec(candidateToken)
  if (guidMatch) return guidMatch[0]
  const jwtMatch = JWT_TOKEN_PATTERN.exec(candidateToken)
  if (jwtMatch) return jwtMatch[0]
  if (!isTokenShaped(candidateToken)) return ""
  if (/^(?:https?|www|localstorage|sessionstorage)/iu.test(candidateToken)) return ""
  return candidateToken
}

export function tokensFromLevelDbText(textValue) {
  const tokens = []
  for (const matchResult of String(textValue ?? "").matchAll(STORED_TOKEN_PATTERN)) {
    const token = tidyStoredToken(matchResult[1])
    if (token) tokens.push(token)
  }
  return uniqueTokenList(tokens)
}

export function tokensFromLogText(textValue) {
  const tokens = []
  for (const matchResult of String(textValue ?? "").matchAll(LOG_TOKEN_PATTERN)) {
    const token = normalizeShadowBotToken(matchResult[1])
    if (isTokenShaped(token)) tokens.push(token)
  }
  return uniqueTokenList(tokens)
}

function readTextSafely(filePath) {
  try {
    return readFileSync(filePath)
  } catch {
    return null
  }
}

function readDirectoryNames(directoryPath) {
  try {
    return readdirSync(directoryPath)
  } catch {
    return []
  }
}

function credentialsFromFiles(directoryPaths, filePattern, tokensOf, labelOf, source) {
  const credentials = []
  for (const directoryPath of directoryPaths) {
    for (const fileName of readDirectoryNames(directoryPath)) {
      if (!filePattern.test(fileName)) continue
      const fileBuffer = readTextSafely(join(directoryPath, fileName))
      if (!fileBuffer) continue
      const tokens = uniqueTokenList([
        ...tokensOf(fileBuffer.toString("latin1")),
        ...tokensOf(fileBuffer.toString("utf16le")),
      ])
      for (const token of tokens) {
        credentials.push({ token, label: labelOf(fileName), source })
      }
    }
  }
  return credentials
}

export function readLevelDbTokens(directoryPaths = []) {
  return credentialsFromFiles(
    directoryPaths,
    /\.(?:log|ldb)$/iu,
    tokensFromLevelDbText,
    (fileName) => `本机 ShadowBot 缓存（${fileName}）`,
    "leveldb",
  )
}

export function readLogTokens(directoryPaths = []) {
  return credentialsFromFiles(
    directoryPaths,
    /\.log$/iu,
    tokensFromLogText,
    (fileName) => `本机 ShadowBot 日志（${fileName}）`,
    "log",
  )
}

export async function fetchDesktopAccount({
  fetchImpl = fetch,
  origin = SHADOWBOT_DESKTOP_ORIGIN,
  timeoutMs = DESKTOP_ACCOUNT_TIMEOUT_MS,
  signal,
} = {}) {
  const timeoutSignal = AbortSignal.timeout(Math.max(1, timeoutMs))
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal

  let response
  try {
    response = await fetchImpl(`${origin}${SHADOWBOT_DESKTOP_ACCOUNT_PATH}`, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: requestSignal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    return {
      ok: false,
      reason: "unreachable",
      error: `读不到 ShadowBot 桌面端账号接口（${origin}）：${String(error?.message || error)}`,
    }
  }

  if (!response.ok) {
    return { ok: false, reason: "http", error: `ShadowBot 桌面端账号接口返回 HTTP ${response.status}` }
  }

  const responseText = await response.text()
  let payload = null
  try {
    payload = JSON.parse(responseText)
  } catch {
    return { ok: false, reason: "invalid", error: "ShadowBot 桌面端账号接口返回的不是 JSON" }
  }

  const accountData = payload?.Data ?? payload?.data ?? payload
  const loggedInValue = accountData?.loggedIn ?? accountData?.LoggedIn ?? payload?.loggedIn
  return {
    ok: true,
    loggedIn: loggedInValue === true,
    token: tidyStoredToken(fieldIgnoreCase(accountData, ACCOUNT_TOKEN_FIELDS)),
    label: fieldIgnoreCase(accountData, ACCOUNT_LABEL_FIELDS),
  }
}

export async function importLocalCredentials({
  fetchImpl = fetch,
  environment = process.env,
  platformName = process.platform,
  levelDbDirectories,
  logDirectories,
  timeoutMs = DESKTOP_ACCOUNT_TIMEOUT_MS,
  signal,
} = {}) {
  const defaultDirectories = shadowBotDataDirectories(environment, platformName)
  const candidateCredentials = []

  const desktopAccount = fetchImpl
    ? await fetchDesktopAccount({ fetchImpl, timeoutMs, signal })
    : null
  if (desktopAccount?.ok && desktopAccount.loggedIn && desktopAccount.token) {
    candidateCredentials.push({
      token: desktopAccount.token,
      label: desktopAccount.label || "ShadowBot 桌面端当前账号",
      source: "desktop",
    })
  }
  candidateCredentials.push(...readLevelDbTokens(levelDbDirectories ?? defaultDirectories.levelDbDirectories))
  candidateCredentials.push(...readLogTokens(logDirectories ?? defaultDirectories.logDirectories))

  const credentials = []
  const seenTokens = new Set()
  for (const credential of candidateCredentials) {
    if (seenTokens.has(credential.token)) continue
    seenTokens.add(credential.token)
    credentials.push(credential)
  }

  if (credentials.length === 0) {
    const desktopFailure = desktopAccount && !desktopAccount.ok ? `：${desktopAccount.error}` : ""
    return { ok: false, error: `${LOCAL_IMPORT_HINT}${desktopFailure}`, credentials: [] }
  }

  const notes = []
  if (desktopAccount?.ok && !desktopAccount.loggedIn) {
    notes.push("ShadowBot 桌面端当前没有登录，token 来自本机缓存或日志。")
  }
  return { ok: true, credentials, notes }
}

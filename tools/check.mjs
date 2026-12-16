#!/usr/bin/env node

import fileSystem from "node:fs"

const { readFileSync } = fileSystem
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const REPOSITORY_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..")
const repositoryPath = (relativePath) => path.join(REPOSITORY_ROOT, relativePath)
const readRepositoryFile = (relativePath) => fileSystem.readFileSync(repositoryPath(relativePath), "utf8")
const repositoryPathExists = (relativePath) => fileSystem.existsSync(repositoryPath(relativePath))

const LINE_COMMENT_MARK = "/" + "/"
const BLOCK_COMMENT_OPEN = "/" + "*"
const BLOCK_COMMENT_CLOSE = "*" + "/"
const MODALITY_KEYS = ["text", "image", "audio", "video", "pdf"]

let failureCount = 0
const checkPassed = (title) => console.log(`✓ ${title}`)
const checkFailed = (title) => {
  failureCount += 1
  console.log(`✗ ${title}`)
}

if (!repositoryPathExists("tests")) {
  console.error("tools/check.mjs 只能在仓库根目录运行（缺 tests/）")
  process.exit(1)
}

const sourceModulePaths = fileSystem
  .readdirSync(repositoryPath("src"))
  .filter((sourceFileName) => sourceFileName.endsWith(".mjs"))
  .map((sourceFileName) => `src/${sourceFileName}`)

const toolFilePaths = fileSystem
  .readdirSync(repositoryPath("tools"))
  .filter((toolFileName) => toolFileName.endsWith(".mjs"))
  .map((toolFileName) => `tools/${toolFileName}`)

const testFilePaths = fileSystem
  .readdirSync(repositoryPath("tests"))
  .filter((testFileName) => testFileName.endsWith(".mjs"))
  .map((testFileName) => `tests/${testFileName}`)

const codeFilePaths = ["index.mjs", ...sourceModulePaths, ...toolFilePaths, ...testFilePaths]

const { MODEL_DEFS } = await import(pathToFileURL(repositoryPath("src/models.mjs")).href)
const { SHADOWBOT_CONSOLE_LOGIN_URL, SHADOWBOT_COOKIE_TOKEN_NAMES, SHADOWBOT_REGISTER_URL, SHADOWBOT_TOKEN_STORAGE_KEYS } =
  await import(pathToFileURL(repositoryPath("src/browser-login.mjs")).href)
const browserLoginSourceText = readRepositoryFile("src/browser-login.mjs")
const expressionSourceOf = (constantName) => {
  const startIndex = browserLoginSourceText.indexOf(`${constantName} = [`)
  if (startIndex === -1) return ""
  const joinIndex = browserLoginSourceText.indexOf("].join(", startIndex)
  if (joinIndex === -1) return ""
  const lineEndIndex = browserLoginSourceText.indexOf(String.fromCharCode(10), joinIndex)
  return browserLoginSourceText.slice(startIndex, lineEndIndex === -1 ? undefined : lineEndIndex)
}
const CONSOLE_TOKEN_EXPRESSION_SOURCE = expressionSourceOf("CONSOLE_TOKEN_EXPRESSION")
const REGISTER_ENTRY_EXPRESSION_SOURCE = expressionSourceOf("REGISTER_ENTRY_EXPRESSION")
const {
  SHADOWBOT_BASE_URL,
  SHADOWBOT_CHAT_COMPLETIONS_PATH,
  SHADOWBOT_CHAT_RESPONSES_PATH,
  SHADOWBOT_NATIVE_CHAT_PATH,
  SHADOWBOT_ROLE_CODE,
  chatPathForModel,
} = await import(pathToFileURL(repositoryPath("src/transport.mjs")).href)

const packageManifest = JSON.parse(readRepositoryFile("package.json"))

{
  const manifestProblems = []
  if (packageManifest.name !== "@johorion/magpie-shadowbot") manifestProblems.push("package name 应为 @johorion/magpie-shadowbot")
  if (!packageManifest.version) manifestProblems.push("缺 version")
  if (packageManifest.type !== "module") manifestProblems.push('type 必须是 "module"')
  if (packageManifest.main !== "./index.mjs") manifestProblems.push("main 必须是 ./index.mjs")
  if (packageManifest.exports !== "./index.mjs") manifestProblems.push("exports 必须是 ./index.mjs")
  if (packageManifest.license !== "MIT") manifestProblems.push("license 必须是 MIT")
  if (!packageManifest.engines?.node) manifestProblems.push("缺 engines.node")
  if (packageManifest.magpie?.name !== "影刀 ShadowBot") manifestProblems.push("magpie.name 必须是 影刀 ShadowBot")
  if (!packageManifest.magpie?.icon?.startsWith("data:image/png;base64,")) {
    manifestProblems.push("magpie.icon 必须是官方 PNG 的 data URI")
  }
  if (!Number.isInteger(packageManifest.magpie?.maxConcurrency) || packageManifest.magpie.maxConcurrency <= 0) {
    manifestProblems.push("magpie.maxConcurrency 必须是正整数")
  }

  const packagedFiles = packageManifest.files || []
  const unpackagedModules = sourceModulePaths.filter(
    (modulePath) => !packagedFiles.some((packagedEntry) => packagedEntry === "src/" || packagedEntry === modulePath),
  )
  if (unpackagedModules.length) manifestProblems.push(`package.json.files 没覆盖：${unpackagedModules.join(", ")}`)
  for (const requiredFile of ["index.mjs", "README.md", "CHANGELOG.md", "LICENSE"]) {
    if (!packagedFiles.includes(requiredFile)) manifestProblems.push(`files 少了 ${requiredFile}`)
    if (!repositoryPathExists(requiredFile)) manifestProblems.push(`仓库里缺 ${requiredFile}`)
  }
  if (packagedFiles.includes("tools/")) manifestProblems.push("files 不能包含 tools/：自检脚本只在仓库运行")
  if (packagedFiles.includes("tests/")) manifestProblems.push("files 不能包含 tests/")

  if (manifestProblems.length) manifestProblems.forEach(checkFailed)
  else checkPassed(`package.json 契约完整，打包覆盖 ${sourceModulePaths.length} 个源码模块`)
}

const pluginModule = await import(pathToFileURL(repositoryPath("index.mjs")).href)
const exportedFunctions = Object.entries(pluginModule).filter(([, exportedValue]) => typeof exportedValue === "function")

let pluginHooks = null
if (exportedFunctions.length !== 1) {
  checkFailed(`入口只能导出一个函数，现在有 ${exportedFunctions.length} 个`)
} else {
  const [exportName, exportedFactory] = exportedFunctions[0]
  if (exportName !== "ShadowBotPlugin") checkFailed(`入口函数名应为 ShadowBotPlugin，实际是 ${exportName}`)
  pluginHooks = await exportedFactory()
  const hookProblems = []
  if (typeof pluginHooks.config !== "function") hookProblems.push("缺 config 钩子")
  if (!pluginHooks.auth) hookProblems.push("缺 auth 钩子")
  if (pluginHooks.auth?.provider !== "shadowbot") hookProblems.push("auth.provider 必须是 shadowbot")
  if (typeof pluginHooks.auth?.loader !== "function") hookProblems.push("缺 auth.loader")
  if (!Array.isArray(pluginHooks.auth?.methods) || pluginHooks.auth.methods.length !== 2) {
    hookProblems.push("auth.methods 必须是浏览器登录、从本机导入两条")
  }
  if (Array.isArray(pluginHooks.auth?.methods) && pluginHooks.auth.methods.some((methodEntry) => methodEntry.type !== "oauth")) {
    hookProblems.push("auth.methods 必须全部是 oauth 类型")
  }
  if (typeof pluginHooks.auth?.usage !== "function") hookProblems.push("缺 auth.usage")
  if (!pluginHooks.auth?.icon?.startsWith("data:image/png;base64,")) {
    hookProblems.push("auth.icon 必须是官方 PNG 的 data URI")
  }
  if (typeof pluginHooks.auth?.import !== "function") hookProblems.push("缺 auth.import 多账号导入")
  if (pluginHooks.provider?.id !== "shadowbot") hookProblems.push("provider.id 必须是 shadowbot")
  if (typeof pluginHooks.provider?.models !== "function") hookProblems.push("缺 provider.models")
  if (packageManifest.magpie?.icon !== pluginHooks.auth?.icon) hookProblems.push("插件卡图标与 auth.icon 不一致")
  if (packageManifest.magpie?.maxConcurrency !== pluginHooks.auth?.maxConcurrency) {
    hookProblems.push("插件卡并发上限与 auth.maxConcurrency 不一致")
  }
  if (hookProblems.length) hookProblems.forEach(checkFailed)
  else checkPassed("插件钩子形状完整（config / auth / provider / import）")
}

if (pluginHooks) {
  const providerConfig = {}
  await pluginHooks.config(providerConfig)
  const providerDeclaration = providerConfig.provider?.shadowbot
  if (!providerDeclaration) {
    checkFailed("config 没有注册 provider.shadowbot")
  } else {
    const declarationProblems = []
    if (providerDeclaration.name !== "影刀 ShadowBot") declarationProblems.push("provider 显示名必须是 影刀 ShadowBot")
    if (providerDeclaration.npm !== "@ai-sdk/openai-compatible") declarationProblems.push("provider npm 必须是 @ai-sdk/openai-compatible")
    if (providerDeclaration.api !== SHADOWBOT_BASE_URL) declarationProblems.push("provider.api 必须指向 ShadowBot 云端基址")
    const website = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).magpie.providers.shadowbot.website
    if (providerDeclaration.website !== website) declarationProblems.push(`provider.website 必须是 ${website}`)
    const modelIds = Object.keys(providerDeclaration.models || {})
    if (modelIds.length !== MODEL_DEFS.length) {
      declarationProblems.push(`静态模型表应有 ${MODEL_DEFS.length} 个模型，实际 ${modelIds.length} 个`)
    }
    for (const modelDef of MODEL_DEFS) {
      const modelRecord = providerDeclaration.models?.[modelDef.id]
      if (!modelRecord) {
        declarationProblems.push(`静态模型表缺 ${modelDef.id}`)
        continue
      }
      if (modelRecord.id !== modelDef.id) declarationProblems.push(`模型 ${modelDef.id} 的 id 不一致`)
      if (!modelRecord.name) declarationProblems.push(`模型 ${modelDef.id} 缺 name`)
      if (modelRecord.api?.url !== SHADOWBOT_BASE_URL) declarationProblems.push(`模型 ${modelDef.id} 没有指向云端基址`)
      if (modelRecord.limit?.context !== modelDef.context || modelRecord.limit?.output !== modelDef.output) {
        declarationProblems.push(`模型 ${modelDef.id} 的规格与 MODEL_DEFS 不一致`)
      }
      if (modelRecord.tool_call !== modelDef.toolcall || modelRecord.toolcall !== modelDef.toolcall) {
        declarationProblems.push(`模型 ${modelDef.id} 的 tool_call/toolcall 与实现不一致`)
      }
      if (modelRecord.temperature !== modelDef.temperature) {
        declarationProblems.push(`模型 ${modelDef.id} 的 temperature 与实现不一致`)
      }
      if (modelRecord.capabilities?.reasoning !== (modelDef.reasoning.length > 0)) {
        declarationProblems.push(`模型 ${modelDef.id} 的思考能力与 MODEL_DEFS 不一致`)
      }
      for (const modalityKey of MODALITY_KEYS) {
        if (typeof modelRecord.capabilities?.input?.[modalityKey] !== "boolean") {
          declarationProblems.push(`模型 ${modelDef.id} 的 capabilities.input.${modalityKey} 必须是布尔值`)
        }
        if (typeof modelRecord.capabilities?.output?.[modalityKey] !== "boolean") {
          declarationProblems.push(`模型 ${modelDef.id} 的 capabilities.output.${modalityKey} 必须是布尔值`)
        }
      }
      if (modelRecord.capabilities?.interleaved !== false) {
        declarationProblems.push(`模型 ${modelDef.id} 的 interleaved 必须是 false`)
      }
      if (modelDef.native && Object.hasOwn(modelRecord, "variants")) {
        declarationProblems.push(`native 模型 ${modelDef.id} 不应声明 variants`)
      }
      if (!modelDef.native && !modelRecord.variants) {
        declarationProblems.push(`中转模型 ${modelDef.id} 必须声明 variants`)
      }
    }
    if (declarationProblems.length) declarationProblems.forEach(checkFailed)
    else checkPassed(`config 注册云端 provider 与 ${MODEL_DEFS.length} 个模型，能力字段完整`)
  }
}

{
  const transportProblems = []
  if (SHADOWBOT_BASE_URL !== "https://api.winrobot360.com") transportProblems.push("云端基址必须是 https://api.winrobot360.com")
  if (SHADOWBOT_CHAT_COMPLETIONS_PATH !== "/api/rpa-ai/v1/chat/completions") {
    transportProblems.push("completions 路径必须是 /api/rpa-ai/v1/chat/completions")
  }
  if (SHADOWBOT_CHAT_RESPONSES_PATH !== "/api/rpa-ai/v1/chat/responses") {
    transportProblems.push("responses 路径必须是 /api/rpa-ai/v1/chat/responses")
  }
  if (SHADOWBOT_NATIVE_CHAT_PATH !== "/api/v1/ai/chat") transportProblems.push("native 路径必须是 /api/v1/ai/chat")
  if (SHADOWBOT_ROLE_CODE !== "copilot") transportProblems.push("roleCode 必须是 copilot")

  for (const modelDef of MODEL_DEFS) {
    const expectedPath = modelDef.native
      ? SHADOWBOT_NATIVE_CHAT_PATH
      : modelDef.id.startsWith("gpt-")
        ? SHADOWBOT_CHAT_RESPONSES_PATH
        : SHADOWBOT_CHAT_COMPLETIONS_PATH
    if (chatPathForModel(modelDef.id) !== expectedPath) transportProblems.push(`模型 ${modelDef.id} 的云端路径不正确`)
  }

  const transportSource = readRepositoryFile("src/transport.mjs")
  for (const forbiddenField of ["chatId", "sessionId", "appId", "isDisableProxy"]) {
    if (transportSource.includes(forbiddenField)) transportProblems.push(`transport 不应出现 ${forbiddenField}`)
  }

  if (transportProblems.length) transportProblems.forEach(checkFailed)
  else checkPassed("transport 指向 ShadowBot 云端 completions、responses 与 native 接口，六个模型路径正确")
}

{
  const scannedCodePaths = codeFilePaths.filter((scannedFilePath) => scannedFilePath !== "tools/check.mjs")
  const desktopApiFiles = new Set(["src/local-import.mjs", "tests/local-import.test.mjs"])
  const loopbackFiles = new Set([
    ...desktopApiFiles,
    "src/browser-runtime.mjs",
    "tests/browser-runtime.test.mjs",
    "src/browser-login.mjs",
    "tests/browser-login.test.mjs",
  ])
  const localApiOffences = []
  for (const codeFilePath of scannedCodePaths) {
    const codeText = readRepositoryFile(codeFilePath)
    if (!desktopApiFiles.has(codeFilePath) && /42500/iu.test(codeText)) {
      localApiOffences.push(`${codeFilePath} 仍含本机 42500 痕迹`)
    }
    if (!loopbackFiles.has(codeFilePath) && /127\.0\.0\.1|localhost/iu.test(codeText)) {
      localApiOffences.push(`${codeFilePath} 依赖本机回环地址`)
    }
  }
  if (localApiOffences.length) localApiOffences.forEach(checkFailed)
  else checkPassed("42500 只在 src/local-import.mjs，聊天模块不依赖本机接口")
}

{
  const chatModulePaths = ["index.mjs", "src/account-info.mjs", "src/credential.mjs", "src/errors.mjs", "src/models.mjs", "src/transport.mjs"]
  const chatProblems = []
  for (const modulePath of chatModulePaths) {
    const codeText = readRepositoryFile(modulePath)
    for (const urlMatch of codeText.matchAll(/https?:\/\/[A-Za-z0-9.-]+/gu)) {
      if (!urlMatch[0].startsWith(SHADOWBOT_BASE_URL)) chatProblems.push(`${modulePath} 出现非云端地址 ${urlMatch[0]}`)
    }
    if (/42500|127\.0\.0\.1|localhost/iu.test(codeText)) chatProblems.push(`${modulePath} 出现本机接口痕迹`)
  }
  if (chatProblems.length) chatProblems.forEach(checkFailed)
  else checkPassed("聊天路径只访问 ShadowBot 云端基址")
}

{
  const consoleKeysPresent = ["ACCESS_TOKEN", "accessToken", "access_token", "token"].every((storageKey) =>
    SHADOWBOT_TOKEN_STORAGE_KEYS.includes(storageKey),
  )
  if (SHADOWBOT_CONSOLE_LOGIN_URL !== "https://rpa-client.yingdao.com/login" || !consoleKeysPresent) {
    checkFailed("浏览器登录必须打开 rpa-client.yingdao.com 登录页并读取四个 localStorage 键")
  } else {
    checkPassed("浏览器登录指向客户端登录页，读取四个 localStorage 键")
  }
}

{
  const registerProblems = []
  if (SHADOWBOT_REGISTER_URL !== `https://www.yingdao.com/register?url_name=${encodeURIComponent(SHADOWBOT_CONSOLE_LOGIN_URL)}`) {
    registerProblems.push("注册链接必须是官网注册页并带 url_name 回跳参数")
  }
  const expressionSources = [CONSOLE_TOKEN_EXPRESSION_SOURCE, REGISTER_ENTRY_EXPRESSION_SOURCE]
  for (const [expressionIndex, expressionSource] of expressionSources.entries()) {
    if (!expressionSource.includes('].join("; ")')) {
      registerProblems.push(`页面表达式 ${expressionIndex + 1} 必须用分号连接，空格连接会被 Runtime.evaluate 当语法错误静默吞掉`)
    }
  }
  const registerExpression = REGISTER_ENTRY_EXPRESSION_SOURCE
  for (const requiredText of ["xybot-sso-login-logon", "还没账号", "logon", "window.open"]) {
    if (!registerExpression.includes(requiredText)) registerProblems.push(`注册入口注入缺 ${requiredText}`)
  }
  if (!SHADOWBOT_COOKIE_TOKEN_NAMES.includes("token")) registerProblems.push("cookie 兜底必须读 token 键")
  if (registerProblems.length) registerProblems.forEach(checkFailed)
  else checkPassed("登录页自动补注册入口，页面表达式用分号连接，token 兜底读 cookie")
}

{
  const browserLoginSource = readRepositoryFile("src/browser-login.mjs")
  const profileProblems = []
  if (browserLoginSource.includes("--disable-blink-features=AutomationControlled")) {
    profileProblems.push("浏览器启动不能带 --disable-blink-features=AutomationControlled（会触发 Chrome 不受支持标记横幅）")
  }
  if (!browserLoginSource.includes("prepareBrowserPage")) {
    profileProblems.push("浏览器登录必须用 browser-runtime 的 prepareBrowserPage 注入 webdriver=false")
  }
  if (!browserLoginSource.includes("--exclude-switches=enable-automation")) {
    profileProblems.push("浏览器启动必须排除 enable-automation 开关")
  }
  if (!browserLoginSource.includes("--no-proxy-server")) {
    profileProblems.push("浏览器登录必须直连，不继承可能失效的系统代理")
  }
  if (!browserLoginSource.includes("--no-first-run") || !browserLoginSource.includes("--no-default-browser-check")) {
    profileProblems.push("浏览器启动必须保留 --no-first-run 与 --no-default-browser-check")
  }
  if (browserLoginSource.includes("--enable-automation")) profileProblems.push("浏览器启动不能带 --enable-automation")
  if (!browserLoginSource.includes("mkdtempSync")) profileProblems.push("每次浏览器登录必须使用新建的临时 profile")
  if (!browserLoginSource.includes("rmSync")) profileProblems.push("浏览器登录结束必须删除临时 profile")
  if (browserLoginSource.includes("browserProfileDirectory")) profileProblems.push("不能复用固定 profile 目录")
  if (!browserLoginSource.includes("execFile(")) profileProblems.push("注册表查询必须异步，不能阻塞事件循环")

  if (profileProblems.length) profileProblems.forEach(checkFailed)
  else checkPassed("浏览器登录使用临时 profile 并删除，启动参数规避 webdriver 识别，注册表异步查询")
}

{
  const removedFeatureTexts = [
    ["tokensFromText", "粘贴 token 解析器"],
    ["SIGN_IN_HINT", "粘贴 token 提示"],
    ["TOKEN_FIELD_PREFIX", "粘贴 token 前缀正则"],
    ["MAGPIE_SHADOWBOT_QUOTA_CACHE", "积分池缓存环境变量"],
    ["粘贴平台 token", "粘贴 token 文案"],
  ]
  const removedFeatureProblems = []
  for (const scannedFilePath of ["index.mjs", ...sourceModulePaths, ...testFilePaths]) {
    const codeText = readRepositoryFile(scannedFilePath)
    for (const [removedText, removedLabel] of removedFeatureTexts) {
      if (codeText.includes(removedText)) removedFeatureProblems.push(`${scannedFilePath} 仍含${removedLabel}`)
    }
  }
  if (removedFeatureProblems.length) removedFeatureProblems.forEach(checkFailed)
  else checkPassed("代码与测试没有粘贴登录、积分池缓存残留")
}

{
  const readmeText = readRepositoryFile("README.md")
  const readmeProblems = []
  for (const requiredText of ["6 个模型", "浏览器登录", "从本机导入", "/api/v1/ai/chat", "AI 对话次数", "影刀指令次数", "非 2xx"]) {
    if (!readmeText.includes(requiredText)) readmeProblems.push(`README 缺 ${requiredText}`)
  }
  for (const removedText of ["三条入口", "OpenCode", "粘贴平台 token"]) {
    if (readmeText.includes(removedText)) readmeProblems.push(`README 仍含 ${removedText}`)
  }
  if (readmeProblems.length) readmeProblems.forEach(checkFailed)
  else checkPassed("README 与登录入口、native 请求体、模型数量与错误透传一致")
}

{
  const changelogText = readRepositoryFile("CHANGELOG.md")
  const changelogProblems = []
  const versionHeadings = [...changelogText.matchAll(/^## (\d+\.\d+\.\d+)(.*)$/gmu)]
  if (versionHeadings.length === 0) changelogProblems.push("CHANGELOG 没有版本条目")
  else {
    if (versionHeadings[0][1] !== packageManifest.version) {
      changelogProblems.push(`CHANGELOG 最新版本 ${versionHeadings[0][1]} 与 package.json ${packageManifest.version} 不一致`)
    }
    for (const versionHeading of versionHeadings) {
      if (!/—\s*\d{4}-\d{2}-\d{2}/u.test(versionHeading[2])) {
        changelogProblems.push(`CHANGELOG ${versionHeading[1]} 缺日期`)
      }
    }
  }
  if (changelogProblems.length) changelogProblems.forEach(checkFailed)
  else checkPassed("CHANGELOG 版本与 package.json 一致，所有版本都有日期")
}

{
  const commentOffences = []
  for (const codeFilePath of codeFilePaths) {
    for (const [lineIndex, sourceLine] of readRepositoryFile(codeFilePath).split("\n").entries()) {
      if (/^\s*(\/\/|\/\*|\*)/u.test(sourceLine)) {
        commentOffences.push(`${codeFilePath}:${lineIndex + 1} 有注释行`)
        continue
      }
      const strippedLine = sourceLine.replace(/[a-zA-Z][a-zA-Z0-9+.-]*:\/\/\S+/gu, "").replace(/\\\//gu, "")
      if (strippedLine.includes(LINE_COMMENT_MARK)) commentOffences.push(`${codeFilePath}:${lineIndex + 1} 行尾有行注释`)
      if (strippedLine.includes(BLOCK_COMMENT_OPEN) || strippedLine.includes(BLOCK_COMMENT_CLOSE)) {
        commentOffences.push(`${codeFilePath}:${lineIndex + 1} 有块注释标记`)
      }
    }
  }
  if (commentOffences.length) commentOffences.forEach(checkFailed)
  else checkPassed("代码里没有注释")
}

{
  const shortNamePatterns = [
    /\b(?:const|let|var|function|class)\s+([A-Za-z_$][A-Za-z0-9_$]?)\b/gu,
    /\bfunction\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]?)\s*[,)]/gu,
    /\(\s*([A-Za-z_$][A-Za-z0-9_$]?)\s*\)\s*=>/gu,
    /\bcatch\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]?)\s*\)/gu,
  ]
  const shortNameOffences = []
  for (const sourceFilePath of codeFilePaths) {
    for (const [lineIndex, sourceLine] of readRepositoryFile(sourceFilePath).split("\n").entries()) {
      for (const shortNamePattern of shortNamePatterns) {
        shortNamePattern.lastIndex = 0
        for (const nameMatch of sourceLine.matchAll(shortNamePattern)) {
          shortNameOffences.push(`${sourceFilePath}:${lineIndex + 1} 用了过短名称 ${nameMatch[1]}`)
        }
      }
    }
  }
  if (shortNameOffences.length) shortNameOffences.forEach(checkFailed)
  else checkPassed("变量与函数名都表明用途")
}

{
  const secretFilePaths = ["index.mjs", "README.md", "CHANGELOG.md", ...sourceModulePaths, ...testFilePaths]
  const secretPatterns = [
    [/eyJ[A-Za-z0-9_-]{20,}\./u, "疑似 JWT"],
    [/Bearer\s+[A-Za-z0-9._-]{24,}/u, "疑似真实 Bearer 令牌"],
    [/[A-Za-z]:[\\/](?:Users|AI|magpie)(?:[\\/]|$)/u, "本机绝对路径"],
  ]
  const secretOffences = []
  for (const secretFilePath of secretFilePaths) {
    const secretText = readRepositoryFile(secretFilePath)
    for (const [secretPattern, secretLabel] of secretPatterns) {
      if (secretPattern.test(secretText)) secretOffences.push(`${secretFilePath}: ${secretLabel}`)
    }
  }
  if (secretOffences.length) secretOffences.forEach(checkFailed)
  else checkPassed("没有真实凭据与本机绝对路径")
}

{
  const textFilePaths = [
    "index.mjs",
    "package.json",
    "README.md",
    "CHANGELOG.md",
    "LICENSE",
    ".gitignore",
    ".gitattributes",
    ...sourceModulePaths,
    ...testFilePaths,
    ...toolFilePaths,
  ]
  const formatProblems = []
  for (const textFilePath of textFilePaths) {
    const textValue = readRepositoryFile(textFilePath)
    if (textValue.includes("\r")) formatProblems.push(`${textFilePath} 含 CRLF`)
    if (textValue.includes("\t")) formatProblems.push(`${textFilePath} 含 tab`)
    if (textValue.charCodeAt(0) === 0xfeff) formatProblems.push(`${textFilePath} 含 BOM`)
    if (!textValue.endsWith("\n")) formatProblems.push(`${textFilePath} 缺结尾换行`)
    for (const [lineIndex, sourceLine] of textValue.split("\n").entries()) {
      if (/[ ]+$/u.test(sourceLine)) {
        formatProblems.push(`${textFilePath}:${lineIndex + 1} 有行尾空白`)
        break
      }
    }
  }
  if (formatProblems.length) formatProblems.forEach(checkFailed)
  else checkPassed("所有文本文件使用 LF、无 tab、无 BOM、无行尾空白")
}

{
  const attributesText = readRepositoryFile(".gitattributes")
  const ignoreText = readRepositoryFile(".gitignore")
  const repositoryProblems = []
  if (!attributesText.includes("* text=auto eol=lf")) repositoryProblems.push(".gitattributes 必须声明 * text=auto eol=lf")
  for (const ignoreRule of [".env*", "*.tgz"]) {
    if (!ignoreText.includes(ignoreRule)) repositoryProblems.push(`.gitignore 缺 ${ignoreRule}`)
  }
  if (ignoreText.includes(".worktrees/")) repositoryProblems.push(".gitignore 不应保留未使用的 .worktrees/")
  if (repositoryProblems.length) repositoryProblems.forEach(checkFailed)
  else checkPassed(".gitattributes 与 .gitignore 规则正确")
}

console.log(failureCount ? `\n${failureCount} 项未通过` : "\n全部通过")
process.exit(failureCount ? 1 : 0)

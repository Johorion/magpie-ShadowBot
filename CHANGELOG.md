# Changelog

## 0.10.2 — 2026-12-16

- 非 2xx 响应原样透传上游状态码与正文；403、404、429、5xx 不再改写；429 保留 `Retry-After`；401 只在登录失效证据时带 `X-Magpie-Sign-In: expired`；402 带 `kept`。
- HTTP 200 业务错误按语义映射状态码并保留上游 message 原文；移除本地超时与 `renew`、`cost`、`status` 等无依据字段。
- 未知模型不本地 404，原样交上游判定；gpt responses 路径把工具历史转为原生 `function_call` / `function_call_output`，不再扁平化成文本。
- 上游未返回 usage 时省略 usage，不再输出固定 0；补齐模型能力字段检查。
- 验证：`node --test "tests/*.test.mjs"` 117 项通过；`node tools/check.mjs` 全部通过。

## 0.10.1 — 2026-12-04

- 修复 `gpt-*` 模型带工具历史的第二轮请求 503：responses 路径现在把 chat 形状的 `messages` 转成 Responses 能接受的输入。`role:"tool"` / `"function"` 变成 `role:"user"` 文本并保留工具名与结果；`assistant.tool_calls` 变成 assistant 文本并保留工具名与参数；丢掉 `tool_calls` / `tool_call_id` / `name`；每项都有字符串 `content`；相邻同 role 合并。非 `gpt-` 的 completions 路径不变。
- 测试 109 → 110，新增工具历史转换用例。

## 0.10.0 — 2026-12-03

- 登录页补出注册入口：影刀客户端登录页 `https://rpa-client.yingdao.com/login` 本身没有注册按钮，插件在页面加载后往官方留白的 `.xybot-sso-login-logon` 容器里插入「还没账号？注册」，用的是官方 `.logon` 类名，样式由页面自己给，不写死颜色与字号。
- 注册链接走官网注册页 `https://www.yingdao.com/register?url_name=<登录页地址>`，注册成功按 `url_name` 回到登录页继续登录；注册入口重复执行只会插一次，页面本来就有则不插，补出入口写进登录结果的 `warnings`。
- 修掉浏览器登录读不到 token 的根因：两段注入脚本原先用空格连接，`const values = [] for (...)` 是语法错误，`Runtime.evaluate` 抛异常后被静默吞成空字符串，token 一直读不到。改成用分号连接，并在真实 Edge 上复验注入与 token 读取都生效。
- token 兜底增加 cookie：`localStorage` 四个键都读不到时，再读 `www.yingdao.com` / `rpa-client.yingdao.com` / `yingdao.com` 上的 `token`、`ACCESS_TOKEN`、`accessToken`、`access_token`。官网注册成功只写 `token` cookie，这条兜底让注册完直接可用。
- 页面连接按 `/login` 精确选目标页，注册页在同一窗口打开时不会连错页面。
- `model` 归一：`loader` 接受模型 id、显示名与 `provider/` 前缀形式，中文全角括号与空格都能解析；`/v1/models` 只返回 id。之前用显示名 `DeepSeek V4.1 Flash 1017（经典）` 或 `影刀指令助手（100 次额度）` 会 404。
- 未知模型仍返回 404，但错误信息里列出全部可用 id。
- 自检新增：注册链接必须是官网注册页且带 `url_name`；页面表达式必须用分号连接；注入脚本必须含官方类名与 `window.open`；cookie 兜底必须包含 `token` 键。
- 测试从 100 增到 109：覆盖显示名解析、括号与空格变体、未知模型、`/v1/models` 只返回 id、注册入口注入与不重复注入、cookie 兜底。

## 0.9.0 — 2026-12-01

- 模型能力表同时写 `tool_call`（config 形状）与 `toolcall`（provider 形状），补齐 `capabilities.input/output` 五个模态键、`interleaved`、顶层 `reasoning`/`attachment`/`temperature`。
- 四个中转模型实测并透传 `temperature`、`tools`、`tool_choice`、`max_tokens`、`reasoning_effort`，解析并返回 `tool_calls`/`function_call`；`gpt-` 模型自动转换 responses 形状的 tools。
- 两个 native 模型的 `temperature`、`toolcall` 与思考档位如实降级为 `false`，不再声明无法使用的能力。
- token 校验改用 `GET /api/v1/user/info/rich`，不消耗聊天次数；增加 15 秒超时与取消传播，网络或 5xx 暂时失败不加入永久拒绝。
- 浏览器启动任何异常都会关闭 Chromium；临时 profile 删除失败返回 `warnings` 与路径；localStorage 逐个校验四个键；注册表回退改为异步并发查询并缓存。
- 本机 LevelDB 解析支持 `ACCESS_TOKEN`、`XBOT_ACCESS_TOKEN`、`access_token`、`accessToken`、`token`。
- 删除「粘贴平台 token」残留：`SIGN_IN_HINT`、`tokensFromText`、`TOKEN_FIELD_PREFIX` 与相关测试。
- 删除积分池缓存残留：`MAGPIE_SHADOWBOT_QUOTA_CACHE`、`node:os` 与旧测试名。
- `usage` 把 `used`/`amount`/`available` 夹到合法范围；只有账号资料接口 401/403 才返回 `signIn: "expired"`，次数接口 401/403 保持登录，两套次数都读不到时才提示；网络错误与认证错误分开；次数响应兼容 `data.data` 与直接 `data`。
- `reasoning_effort` 同时接受 `reasoningEffort` 与 `reasoning.effort`；`max_tokens` 同时接受 `max_completion_tokens` 与 `max_output_tokens`。
- `stream: true` 合成的 SSE 在正文与 `tool_calls` 同时出现时保留正文。
- 错误映射按 `error.code` 分类：本地校验才是 400，上游 HTTP 400 返回 `upstream_error`；429 保留并转发 `Retry-After`；5xx 映射 503；AbortError 原样抛出；上游消息读取兼容 `msg`、`message`、`detail`。
- 合并 LevelDB 与日志两条凭据读取的重复实现。
- 所有云端请求增加默认超时；`JSON.parse("null")` 等非对象请求体返回 400 `invalid_request`。
- 删除 `accounts[].key` 原始 token 列表、`fetchDesktopAccount.data`、`importLocalCredentials.desktop`。
- `config` 钩子改为合并默认值，保留用户修改并补齐新字段与新模型。
- 图标与并发数只保留 `package.json` 一处；npm 包不再包含 `tools/`；增加 `.gitattributes` 并统一 LF。
- 测试补齐 native 请求体与真实响应形状、模型能力形状、上游 400、429、超时/取消、quota clamp 与次数接口 401、LevelDB camelCase、浏览器启动取消、`reasoningEffort` 别名、SSE 正文与 `tool_calls` 并存。

## 0.8.0 — 2026-12-01

- 移除 RPA 积分池与增值服务积分接口；模型不消耗这两个积分池。
- 用量卡片只显示「AI对话次数」和「影刀指令次数」两套次数。

## 0.7.0 — 2026-12-01

- 新增第六个入口 `deepseek-v4.1-flash-1017-magic`，显示名为「影刀指令助手（100 次额度）」，走 `/api/v1/ai/chat`、`roleCode: "magic-block"`。
- `auth.usage` 同时查询 `copilot`（300 次）和 `magic-block`（100 次）两套额度，分别显示。

## 0.6.0 — 2026-12-01

- 改用独立次数接口 `POST /api/v1/ai/chat/config/query`，请求体 `{roleCode:"copilot"}`，不再靠发对话获取次数。
- `auth.usage` 直接读取 `usedChatTimes`、`chatLimitTimes`、`weeklyQuotaRefreshTime`，剩余次数由 `chatLimitTimes - usedChatTimes` 计算。

## 0.5.2 — 2026-12-01

- AI 对话次数缓存持久化到 `~/.cache/magpie/shadowbot-chat-quota.json`，插件重载或页面刷新后仍能显示最后一次次数。
- 次数窗口显示下一次刷新时间，例如「剩余 280 次 · 12-31 17:55 刷新」。

## 0.5.1 — 2026-12-01

- 并发上限从 1 提升到 5；实测 5 路并发全部 200，10 路有 1 个 504。
- `auth.usage` 没有对话次数缓存时，用一次最小对话请求获取额度并缓存 12 小时。

## 0.5.0 — 2026-12-01

- 新增第五个模型 `deepseek-v4.1-flash-1017`，走 `/api/v1/ai/chat`，使用 `user` / `recordList` 请求体。
- OAuth 登录结果只返回 `access`，不再返回 `key`，避免宿主把账号显示成 API key。

## 0.4.3 — 2026-12-01

- 删除「粘贴平台 token」登录方式，只保留浏览器登录与从本机导入。
- 从本机导入会逐个校验 token，过滤过期凭据，只导入能取到账号资料的账号。
- `auth.usage` 增加「AI对话次数」窗口，显示已用/总量/剩余次数。

## 0.4.2 — 2026-12-01

- 浏览器登录改用个人用户可用的 `https://rpa-client.yingdao.com/login`，并读取 `token` / `accessToken` / `ACCESS_TOKEN`。

## 0.4.1 — 2026-12-01

- 新增 `src/account-info.mjs`：用 token 调 `GET /api/v1/user/info/rich`，返回 `accountId`、`name`、`uuid`、`phone`、`plan`、`expiresAt`、`remainDays`；失败返回空资料。
- 浏览器登录、从本机导入、粘贴平台 token 登录成功后都查账号资料，账号名用 `data.name`；查不到时分别回退 `ShadowBot` 或本机标签。
- 从本机导入与粘贴平台 token 改为 `oauth` 类型；粘贴方式用 `prompts` 收集 token，`authorize(inputs)` 返回流程，`callback` 校验 token 后返回成功。删除环境变量登录方式，`SHADOWBOT_ACCESS_TOKEN` 仍作为 loader 兜底。
- 新增 `auth.usage`：`plan`、`user`、`until` 来自账号资料接口，`Startup Edition` 显示为「创业版」；「增值服务积分」窗口来自 `POST /api/v1/trade/wallet/page`，优先取 `ai-power` 池，找不到时汇总点数。两个查询复用同一个 token，积分查询失败时为 `windows: []`。
- provider 显示名改为「影刀 ShadowBot」；插件图标换成官方 PNG 的 data URI，`package.json` 与 `index.mjs` 两处一致。
- 测试与 `tools/check.mjs` 同步：断言 provider 名称、图标、三条 oauth 登录方式、账号名与 usage；测试使用假 fetch，不访问网络。

## 0.4.0 — 2026-12-01

- 四个模型改为直连云端对话接口：`gpt-` 前缀走 `POST /api/rpa-ai/v1/chat/responses`，`deepseek-v4.1-flash` 与 `glm-5.3-flash` 走 `POST /api/rpa-ai/v1/chat/completions`。
- 请求体改为 `{"roleCode": "copilot", "model": "<模型 id>", "stream": false, "messages": [...]}`，`messages` 沿用 OpenAI 消息数组；删除 `user`、`recordList`、`isDisableProxy`，不发送 `chatId`、`sessionId`、`appId`。
- `parseChatCompletion` 同时解析 `choices[0].message` 与 `output[].content[].text`，返回 `content`、`reasoning`、`finishReason`、`usage`、`model`。
- HTTP 200 但 `success: false` 或 `code` 不是 200 时抛云端错误并保留上游 `msg`；401/403 映射 `sign_in_required`。
- 浏览器登录的 token 校验改用 `deepseek-v4.1-flash` 发最小请求。
- `auth.loader` 把 OpenAI `messages` 原样传给 transport，不再拼成单段 `user`；流式响应保留真实 `model` 与 `usage`。
- 测试覆盖两条云端路径、四种模型路由、两种响应形状与错误映射；`tools/check.mjs` 同步路径与请求字段契约。
- README 写明四个模型、无需桌面端、登录方式、`roleCode: copilot` 与服务端系统提示词无法删除。

## 0.3.0 — 2026-12-01

- `auth.methods` 改为四条：`浏览器登录`（oauth，自动读 token）、`从本机导入`（api + keyless）、`粘贴平台 token`、`读取环境变量`。
- 新增 `src/browser-login.mjs`：用临时 profile 启动 Chromium 内核浏览器打开 `https://console.yingdao.com/user/login`，轮询 `localStorage` 的 `ACCESS_TOKEN` / `accessToken`，读到后用云端 `POST /api/v1/ai/chat` 做一次最小校验；登录结束、取消或启动失败时关闭进程并删除临时 profile。启动参数带 `--disable-blink-features=AutomationControlled`，不带 `--enable-automation`。支持 Windows / macOS / Linux 的常见 Chromium 内核浏览器，可用 `SHADOWBOT_BROWSER` 指定可执行文件。
- 新增 `src/local-import.mjs`：先读桌面端 `GET /api/v1/account/current`（要求 `Data.loggedIn === true`），再回落到 CEF `Local Storage/leveldb` 与桌面端日志；返回 token 与账号标签，多个不同 token 全部返回。
- 新增 `auth.import`：解析多行粘贴的 token 并合并本机来源，按 token 去重，每条带账号标签或序号。
- 凭据归一化支持字符串、`access`、`key`、`token`，去掉 `Bearer ` 前缀与引号；空值返回结构化 `sign_in_required`，提示改用浏览器登录或本机导入。
- `tools/check.mjs` 允许 `src/local-import.mjs` 出现本机账号接口，新增「聊天路径只访问云端基址」「浏览器登录指向控制台登录页」检查，`auth.methods` 契约检查同步更新。
- 新增 `tests/browser-login.test.mjs`、`tests/local-import.test.mjs`、`tests/credential.test.mjs`，覆盖浏览器登录（假 CDP 与假 localStorage，不启动浏览器）、本机导入、多账号导入与无凭据错误。
- README 重写登录说明；移除 `package.json` 里遗留的 opencode 关键词。

## 0.2.0 — 2026-12-01

- 传输层改为直连 ShadowBot 云端：基址 `https://api.winrobot360.com`，对话接口 `POST /api/v1/ai/chat`，鉴权用 `Authorization: Bearer <token>`。
- 移除本机 42500 接口、OpenCode 启动、桌面端账号读取与桌面端导入逻辑。
- `auth.methods` 改为两条临时入口：粘贴平台 token、读取环境变量 `SHADOWBOT_ACCESS_TOKEN`。没有 token 时明确返回 `401 sign_in_required`。
- `auth.loader` 把 OpenAI `messages` 拼成云端 `user`，解析 `choices[0].message.content`、`reasoning_content` 与 `usage`；流式请求返回聚合后的 SSE。
- `createTransport` 支持注入 `fetchImpl`、`token`、`signal` 与 `baseURL`。
- 测试覆盖云端请求形状、响应解析、模型表与未配置 token 错误。

## 0.1.0 — 2026-12-01

- 建立 magpie-ShadowBot 骨架：provider 注册、四个模型、登录入口与 `readShadowBotCredential` 读取边界。
- 未知能力全部为 `false`，未知规格为 `0`；云端地址与对话路径保持为空。

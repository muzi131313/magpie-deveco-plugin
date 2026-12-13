// DevEco Code（华为）供应商插件 · 常量
//
// 上游（2026-12-13 实测）：
//   推理（流式）   POST https://cn.devecostudio.huawei.com/sse/codeGenie/maas/v2/chat/completions
//   推理（非流式） POST https://cn.devecostudio.huawei.com/sse/codeGenie/maas/v2/no-stream/chat/completions
//   模型配置       GET  https://cn.devecostudio.huawei.com/codeGenie/modelConfig?localVersion=0&pluginVersion=CLI.<版本>
//   每日额度       POST https://cn.devecostudio.huawei.com/sse/codeGenie/queryUsageQuota  body "{}"
//   token 刷新     GET  https://cn.devecostudio.huawei.com/authrouter/auth/api/jwToken/check
//                      headers: { refresh: "true", jwtToken: <JWT> } -> { status, userInfo:{accessToken,...} }
//
// ⚠ 模型名不在路径里，路径固定。模型认 body 里的 `model` 字段（裸名如 "GLM-5.3"）。
// ⚠ 流式请求到 /chat/completions 时 body 必须 stream:true —— 上游对 stream:false 在流式端点
//    直接回 400「argument stream is false」。反之亦然（非流式必须走 no-stream 前缀）。

export const PROVIDER = "deveco"
export const PROVIDER_NAME = "DevEco Code"

export const STUDIO_BASE = "https://cn.devecostudio.huawei.com"
export const MAAS_BASE = `${STUDIO_BASE}/sse/codeGenie/maas/v2`
export const API_URL = MAAS_BASE

export const NPM = "@ai-sdk/openai-compatible"

/** deveco CLI 版本：modelConfig 的 pluginVersion 参数要跟当前 CLI 对齐（上游按版本下发目录）。 */
export const PLUGIN_VERSION = "CLI.0.2.6"

/** access token 有效期（实测：expires - timeStamp = 1_800_000ms = 30 分钟）。 */
export const ACCESS_TTL_MS = 30 * 60_000

/** 刷新提前量：剩 <60s 就先刷新（对齐 deveco 拦截器的行为）。 */
export const REFRESH_LEAD_MS = 60_000

/** 目录进程内缓存。 */
export const CATALOG_TTL_MS = 10 * 60_000

/** 额度进程内缓存（失败短 TTL）。 */
export const USAGE_CACHE_TTL_MS = 60_000
export const USAGE_FAIL_TTL_MS = 5_000

export const REQUEST_TIMEOUT_MS = 20_000
export const CHAT_TIMEOUT_MS = 300_000

// deveco 本机存储路径（登录态的唯一来源 —— 本插件不做独立 OAuth 登录）：
//   ~/.local/share/deveco/auth.json       {deveco:{type:"oauth", access:{...}, refresh:{...}, expires, isRealName}}
//   ~/.config/deveco/token.enc            JWT 密文（同上 KEK/DEK 链解密）—— JWT 内嵌
//                                         access_token + refresh_token，exp 约 30 天（实测 2027-01-12）
//   ~/.config/deveco/token.dek             {kekId, encryptedDek, iv, authTag}
//   ~/.config/deveco/keys/kek-<n>.bin     32 字节 KEK 原始字节
// 解密链：KEK --AES-256-GCM--> DEK --AES-256-GCM--> 明文
//
// auth.json 的 access 字段解出来就是 access token 本身（136 字符一整段，非 JWT）。
// 续期（2026-12-13 实测通）：拿 JWT 调 jwToken/check（refresh:true）换新 accessToken。
// JWT 过期则无法 HTTP 续期 —— 回退借道 `deveco run` 让 deveco 自刷新（见 token.mjs），
// 等同于让用户在 deveco 里重新登录一次。
export const DEVECO_AUTH_PATH = "~/.local/share/deveco/auth.json"
export const DEVECO_TOKEN_ENC_PATH = "~/.config/deveco/token.enc"
export const DEVECO_DEK_PATH = "~/.config/deveco/token.dek"
export const DEVECO_KEYS_DIR = "~/.config/deveco/keys"

/** jwToken/check 续期路径（拼在 STUDIO_BASE 后）。 */
export const REFRESH_PATH = "/authrouter/auth/api/jwToken/check"
export const ERROR_CODES = Object.freeze({
  rateLimited: "rate_limited",
  upstreamUnavailable: "upstream_unavailable",
  upstreamTimeout: "upstream_timeout",
})

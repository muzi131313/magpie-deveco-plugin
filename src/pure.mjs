// DevEco 插件 · 纯函数（无 IO，可单测）

/**
 * magpie 交来的 auth 有四种形态（与 loomy 同构），全部要认：
 *   A `{type:"oauth", access, refresh, expires, accountId, ...}`（本插件 login 回写的主形态）
 *   B `{type:"oauth", access}`
 *   C provider 映射 `{"deveco":{…}, "deveco#xxxx":{…}}`
 *   D 裸字符串
 * access 存的是 **deveco 的 access token 明文**（login 时从 deveco 存储解密后回写），
 * loader 每次请求前会重新读 deveco 存储校准（见 index.mjs），这里只做形态归一。
 */
export function credentialOf(auth) {
  if (typeof auth === "string") {
    const access = auth.trim()
    return access ? { access, accountId: "", expires: undefined } : null
  }
  if (!auth || typeof auth !== "object") return null
  if (typeof auth.access === "string" && auth.access.trim()) return fromRecord(auth)
  const candidates = [auth.deveco, ...Object.values(auth)].filter(
    (v) => v && typeof v === "object" && typeof v.access === "string" && v.access.trim(),
  )
  return candidates.length ? fromRecord(candidates[0]) : null
}

function fromRecord(rec) {
  return {
    access: String(rec.access).trim(),
    accountId: typeof rec.accountId === "string" ? rec.accountId : "",
    expires: typeof rec.expires === "number" ? rec.expires : undefined,
  }
}

/** Chat-Id：32 位 hex（无横线 UUID），与 deveco 拦截器一致。 */
export function makeChatId(rng = Math.random) {
  // 不引 crypto 随机源的纯形态版；调用方多数场景用 crypto.randomUUID，此处兜底。
  let s = ""
  const hex = "0123456789abcdef"
  for (let i = 0; i < 32; i++) s += hex[Math.floor(rng() * 16)]
  return s
}

/**
 * 按 body 的 stream 决定上游路径：
 *   stream === true  -> /chat/completions
 *   其它             -> /no-stream/chat/completions
 * （实测：流式端点收到 stream:false 回 400；非流式必须走 no-stream 前缀。）
 */
export function upstreamPath(body) {
  let stream = false
  try {
    stream = JSON.parse(body || "{}")?.stream === true
  } catch {
    stream = false
  }
  return stream ? "/chat/completions" : "/no-stream/chat/completions"
}

/**
 * 上游 MaaS 对 Accept 头是**端点绑定**校验（2026-12-13 实测矩阵，任一错配回 406）：
 *   /chat/completions        只认 text/event-stream（或通配）
 *   /no-stream/chat/...      只认 application/json（或无头/通配）
 * AI SDK / WorkBuddy 默认发 Accept: application/json，流式请求必挂 —— 必须按路径强制改写。
 */
export function acceptForPath(path) {
  return path.includes("no-stream") ? "application/json" : "text/event-stream"
}

/** 从请求 body 里取 model（供路径/日志用）。 */
export function modelOf(body) {
  try {
    return JSON.parse(body || "{}")?.model ?? ""
  } catch {
    return ""
  }
}

/**
 * queryUsageQuota 响应 -> usage 窗口。
 *
 * 实测响应（2026-12-13）：data.userHourly = { enabled:true, periodHours:24,
 *   nextResetTime:"2026-12-14 00:00:00", usage:{ "<模型>": {total, used, remaining}, ... } }
 * 所有模型条目数值相同 —— 是**一个共享池**（与截图"5亿/天"一致），取第一条即可。
 * userWeekly/userMonthly 实测 enabled:false，无数据。
 *
 * 窗口形态与 magpie 约定一致（见宿主契约 usage.windows）。
 */
export function quotaWindow(payload) {
  const w = payload?.data?.userHourly
  if (!w || w.enabled !== true) return null
  const usage = w.usage && typeof w.usage === "object" ? Object.values(w.usage) : []
  const first = usage[0]
  if (!first || typeof first.total !== "number" || first.total <= 0) return null
  const usedAbs = typeof first.used === "number" && first.used > 0 ? first.used : 0
  const remaining = typeof first.remaining === "number" ? first.remaining : Math.max(0, first.total - usedAbs)
  const resetsAt = parseResetMs(w.nextResetTime)
  // ⚠ 宿主约定（对照 loomy 的 windowsOf）：`used` 是**百分比**（0-100），
  //    `amount` 是**剩余量**、`limit` 是总量 —— 三者语义必须一致，
  //    否则界面「剩余」会显示成已用量（2026-12-14 实测踩到：amount 填了 remaining 但
  //    display 写的是 used，两边对不上）。
  const percent = Math.round((100 * usedAbs) / first.total)
  return {
    name: "今日额度",
    used: Math.max(0, Math.min(100, percent)),
    amount: remaining,
    limit: first.total,
    unit: "token",
    // display 与 amount/limit 同语义：剩余 / 总量。用量与百分比交给宿主按 used 渲染。
    display: `${remaining.toLocaleString("en-US")} / ${first.total.toLocaleString("en-US")} token 剩余`,
    ...(resetsAt ? { resetsAt } : {}),
  }
}

function parseResetMs(s) {
  if (typeof s !== "string") return undefined
  // "2026-12-14 00:00:00" 按北京时间（UTC+8）解析 —— nextResetTime 是东八区墙钟。
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/)
  if (!m) return undefined
  const [, y, mo, d, h, mi, sec] = m.map(Number)
  const ms = Date.UTC(y, mo - 1, d, h, mi, sec) - 8 * 3600_000
  return Number.isFinite(ms) ? ms : undefined
}

/**
 * 上游 Session-Id 头长度上限 **32**（2026-12-13 实测：33 即 400「Session-Id is too long」）。
 * WorkBuddy 的 sessionID 是带横线的 UUID（36 字符），原样透传必超 —— 哈希成 32 位 hex。
 * 哈希而非截断：保证不同会话不撞、同一会话稳定（亲和不丢）。Chat-Id 本就是 32hex，本函数兼容。
 */
export function normalizeSessionId(raw) {
  const s = String(raw ?? "").trim()
  if (!s) return ""
  if (/^[0-9a-f]{32}$/i.test(s)) return s.toLowerCase()
  // FNV-1a 64 位两次拼 128 位再取 32 hex —— 纯函数无 IO，足够做亲和键。
  let h1 = 0xcbf29ce484222325n
  let h2 = 0x84222325cbf29ce4n
  const prime = 0x100000001b3n
  const mask = (1n << 64n) - 1n
  for (let i = 0; i < s.length; i++) {
    const c = BigInt(s.charCodeAt(i))
    h1 = ((h1 ^ c) * prime) & mask
    h2 = ((h2 ^ (c + BigInt(i))) * prime) & mask
  }
  return (h1.toString(16).padStart(16, "0") + h2.toString(16).padStart(16, "0")).slice(0, 32)
}

/** apiKey 占位值：AI SDK 会用它拼 Authorization，我们在 fetch 里删掉换真 token。 */
export const PLACEHOLDER_KEY = "deveco-oauth"

// DevEco · 上游限流保护
//
// 上游（华为 MaaS）对**单位时间请求数**有上限，超了回：
//   403 {"error":{"message":"Too many requests. Please retry later or set up a custom model."}}
// （2026-12-14 实测：dsh 一个 184 步的 agent 循环连续打请求时触发；
//  额度并未耗尽——那是另一个 400/429 语义，这里只处理 403 限流。）
//
// ⚠ 必须做**全局冷却**而不是各请求各退各的：agent 循环会并发打请求，
//   各自退避后会在同一时刻一起重发，再次撞墙（thundering herd）。所以这里维护
//   一个进程级 cooldown 时间戳：任一请求被限流 → 全体在 cooldown 之前等待。
//
// 退避策略（对齐上游「retry later」的语义）：
//   1s → 2s → 4s → 8s（带 0~40% 抖动），最多 MAX_RETRIES 次；
//   仍失败则回 429 + 限流文案 —— agent 看到原始 "Too many requests" 会当 AUTH
//   错误报「API key is invalid」（2026-12-14 实测），必须换成限流措辞。
//
// ⚠ 并发下只能有**一个请求**做退避重试（retry owner）。2026-12-14 实测：6 并发
//   全部各自退避重试时，req5/req6 会连打 4 轮、耗 40s 才回 429 —— 这些重试本身
//   又在给已经限流的上游加压。现在第一个撞 403 的请求认领 owner 负责自愈，
//   其余并发请求立刻回 429 + retry-after（不让 agent 干等 40s）。
//
// 另外给所有请求一个**最小间隔**（MIN_GAP_MS）：即使没被限流，也把并发打散，
// 降低撞到上游窗口的概率。间隔只在「上一次请求发出后 MIN_GAP_MS 内」生效。

export const MAX_RETRIES = 4
export const BASE_DELAY_MS = 1000
export const MAX_DELAY_MS = 8000
/** 全局最小请求间隔：0 表示不限（默认关，只在被限流后短暂启用）。 */
export const MIN_GAP_MS = 300
/** 被限流后全局冷却的上限（避免一条 403 把整条链冻住太久）。 */
export const MAX_COOLDOWN_MS = 15_000
/** 自愈成功后的短暂保护期：让已在途的并发请求快速失败，而不是一起重发。 */
export const RECOVERY_GRACE_MS = 2500

let recoveryUntil = 0
let cooldownUntil = 0
let cooldownSeq = 0 // 冷却代数：区分「本次冷却」和上次已结束的冷却
let retryOwnerSeq = -1 // 当前代由哪个请求负责退避重试（-1 = 无人）
let lastRequestAt = 0
let throttleHits = 0

/** 上游 403 body 是否限流（判据：Too many requests / rate limit 类文案）。 */
export function isRateLimited(bodyText) {
  const s = String(bodyText ?? "")
  return /Too\s+many\s+requests/i.test(s) || /rate[\s_-]?limit/i.test(s)
}

/** 退避时长：指数 + 抖动（0~40%）。attempt 从 0 开始。 */
export function backoffMs(attempt) {
  const base = Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS)
  return Math.round(base * (1 + Math.random() * 0.4))
}

/**
 * 等待放行。
 * - 新请求：若当前冷却已有 owner 在重试 → 不排队，直接 blocked（让调用方回 429）。
 * - owner 自己的重试（forRetry=true）：可以穿过冷却，但仍遵守 MIN_GAP_MS。
 */
export async function waitForGate({ forRetry = false } = {}) {
  let waited = 0
  for (;;) {
    const now = Date.now()
    const cooldownMs = Math.max(0, cooldownUntil - now)
    // ⚠ 必须在每次睡醒后重查：并发请求可能先卡在 MIN_GAP 上，醒来时
    //   另一个请求已经撞限流并设了冷却 —— 只查一次会让它们绕过冷却继续打。
    // 自愈成功后的短保护期同理：在途请求不能因为 cooldown 被清就一起重发。
    const blockedMs = Math.max(recoveryUntil > now ? recoveryUntil - now : 0,
      cooldownMs > 0 && retryOwnerSeq === cooldownSeq ? cooldownMs : 0)
    if (!forRetry && blockedMs > 0) {
      // 至少 3s：覆盖自愈成功后的 2.5s 保护期，免得宿主 1s 后重试又撞上
      return { blocked: true, wait: waited, retryAfterSec: Math.max(3, Math.ceil(blockedMs / 1000)) }
    }
    const gapWait = Math.max(0, lastRequestAt + MIN_GAP_MS - now)
    const wait = Math.max(cooldownMs, gapWait)
    if (wait <= 0) break
    await new Promise((r) => setTimeout(r, wait))
    waited += wait
  }
  lastRequestAt = Date.now()
  return { blocked: false, wait: waited, retryAfterSec: 0 }
}

/**
 * 被限流：延长全局冷却并认领/续约 retry owner。
 * 返回 { owner, waitMs }：只有 owner=true 的请求做退避重试，其余立刻回 429。
 */
export function markRateLimited(delayMs) {
  throttleHits++
  const now = Date.now()
  const hasOwner = retryOwnerSeq === cooldownSeq && cooldownUntil > now
  if (!hasOwner) {
    cooldownSeq++
    retryOwnerSeq = cooldownSeq
  }
  const until = now + Math.min(Math.max(delayMs, 0), MAX_COOLDOWN_MS)
  if (until > cooldownUntil) cooldownUntil = until
  return { owner: !hasOwner, waitMs: Math.max(0, cooldownUntil - now) }
}

/** owner 结束重试（无论成功与否）后释放认领，让下一轮限流可以重新选 owner。 */
export function releaseOwner() {
  retryOwnerSeq = -1
}

/** 一次成功：把冷却清零、计数归零、释放 owner；若刚经历过限流则开短保护期。 */
export function markSuccess() {
  if (throttleHits > 0) recoveryUntil = Date.now() + RECOVERY_GRACE_MS
  cooldownUntil = 0
  throttleHits = 0
  releaseOwner()
}

export function throttleStats() {
  const now = Date.now()
  return {
    throttleHits,
    cooldownInMs: Math.max(0, cooldownUntil - now),
    recoveryInMs: Math.max(0, recoveryUntil - now),
    hasOwner: retryOwnerSeq === cooldownSeq && cooldownUntil > now,
  }
}

/**
 * 额度耗尽判定（2026-12-15 实锤）。
 *
 * DevEco 免费额度用完后上游返回 **403 + QuotaExhausted**，形如：
 *   "You have used up your free quota for the current cycle (used 500674534 tokens).
 *    Your quota will automatically reset at 2026-12-16 00:00:00."
 *
 * 这跟「限流」不是一回事：重试没用，只能等重置或换模型。但两者都是 403，
 * 旧代码只认 isRateLimited → 额度耗尽被判「非限流 403」原样透传 →
 * 宿主把 403 统一归类成 AUTH，agent 界面显示 "API key is invalid"（完全误导，
 * 密钥是好的）。所以必须单独识别，并给出可执行的文案。
 */
export function isQuotaExhausted(bodyText) {
  const s = String(bodyText ?? "")
  return /QuotaExhausted/i.test(s)
    || /used\s+up\s+your\s+free\s+quota/i.test(s)
    || /quota\s+will\s+automatically\s+reset/i.test(s)
}

/**
 * 额度耗尽时回给宿主的错误。
 *
 * 状态码选 402（Payment Required）而不是 403：
 * 403 会被宿主归到 AUTH 类，界面直接显示「API key is invalid」；
 * 402 语义就是「额度/计费问题」，宿主不会误判成密钥失效。
 * 文案里带上上游原文的用量与重置时间，让人一眼知道该等还是该换模型。
 */
export function quotaExhaustedResponse(upstreamBody) {
  let detail = ""
  const raw = String(upstreamBody ?? "")
  const used = raw.match(/used\s+([\d,]+)\s+tokens/i)
  const reset = raw.match(/reset\s+at\s+([0-9T:\-\s.]+?)(?:[).,]|$)/i)
  if (used) detail += `已用 ${used[1]} tokens。`
  if (reset) detail += `额度将于 ${reset[1].trim()} 自动重置。`
  const message = 'DevEco Code 本周期免费额度已耗尽，不是密钥问题（重试无效）。'
    + detail
    + ' 可等待重置后继续，或改用其他模型（如 magpie 下的免费/其它 provider 模型）。'
  return new Response(
    JSON.stringify({
      error: {
        message,
        type: "insufficient_quota",
        code: "quota_exhausted",
        status: 402,
      },
    }),
    { status: 402, headers: { "content-type": "application/json" } },
  )
}

/**
 * 限流时回给宿主的错误（文案必须让 agent 认出是「限流、稍后重试」，
 * 不能让它当 AUTH 失败中断整个循环）。
 * 状态码用 429：宿主契约里 429 = 可退避、可换账号（ERROR-CODES.md 的 rate_limited）。
 */
export function rateLimitedResponse(retryAfterSec) {
  return new Response(
    JSON.stringify({
      error: {
        message: `DevEco Code 上游限流（单位时间请求过多），稍后重试即可。请降低并发，或改用其他模型。`,
        type: "rate_limit_error",
        code: "rate_limited",
        status: 429,
      },
    }),
    {
      status: 429,
      headers: {
        "content-type": "application/json",
        ...(retryAfterSec ? { "retry-after": String(retryAfterSec) } : {}),
      },
    },
  )
}

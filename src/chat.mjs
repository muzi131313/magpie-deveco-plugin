// DevEco · 请求接管（loader 的 fetch）
//
// 只做四件事，其余原样转发（上游本就是 OpenAI 协议，不做协议转换）：
//   ① 路径改写：流式 -> /chat/completions，非流式 -> /no-stream/chat/completions
//      （AI SDK 按标准拼 `${baseURL}/chat/completions` 进来，这里按 body.stream 改）
//   ② 换真 token：删掉 AI SDK 发的占位 Authorization，注入 deveco access token
//   ③ 补头：lang:en / Chat-Id（会话级固定）/ X-DevEco-Improvement-Enabled:false
//   ④ Accept 按路径强制改写（流式 text/event-stream / 非流式 application/json，上游错配回 406）
//   ⑤ Session-Id / X-DevEco-Session 归一化为 32hex（上游上限 32，宿主 UUID 36 位直传必 400）
//   ⑥ 401 时尝试 HTTP 刷新一次再重发（token 30 分钟过期，热路径上必须自愈）
//   ⑦ 406 时纠正 Accept 重发一次（兜底：宿主层改了 Accept 语义时不让整个请求挂掉）
//   ⑧ WaitingInLine（上游排队，2026-12-14 实测）退避后重发：立刻重发只会撞队尾，
//      睡一个短退避（带随机抖动）再试，上限 3 次
//   ⑨ 403「Too many requests」限流保护（2026-12-14 实测）：全局冷却 + 指数退避重试，
//      耗尽后回 429 并把文案改写成限流措辞（否则 agent 会当 AUTH 失败报 "API key is invalid"）
//
// ⚠ SSE 原样透传：不 clone 流（会缓冲住整条流）。只有非流式响应才读 body 判错。
// ⚠ 不做本地额度闸：额度窗口由宿主路由（usage.windows），烧穿了上游回错即可（第一版）。

import { randomUUID } from "node:crypto"
import { MAAS_BASE, ERROR_CODES, CHAT_TIMEOUT_MS } from "./constants.mjs"
import { upstreamPath, modelOf, acceptForPath, normalizeSessionId } from "./pure.mjs"
import { getUsableToken, readDevecoToken } from "./token.mjs"
import {
  MAX_RETRIES,
  isRateLimited,
  isQuotaExhausted,
  quotaExhaustedResponse,
  backoffMs,
  waitForGate,
  markRateLimited,
  markSuccess,
  releaseOwner,
  rateLimitedResponse,
} from "./throttle.mjs"

// Chat-Id 按会话固定：键是 x-deveco-session / x-session-affinity（与 deveco 拦截器一致），
// 没有会话头时按请求随机生成。
const chatIdBySession = new Map()

function chatIdFor(headers) {
  const session = headers.get("x-deveco-session") || headers.get("x-session-affinity")
  if (session) {
    let id = chatIdBySession.get(session)
    if (!id) {
      id = randomUUID().replace(/-/g, "")
      if (chatIdBySession.size > 512) chatIdBySession.clear()
      chatIdBySession.set(session, id)
    }
    return { id, session }
  }
  return { id: randomUUID().replace(/-/g, ""), session: undefined }
}

function jsonResponse(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json" },
  })
}

async function readBodyText(input, init) {
  if (typeof init?.body === "string") return init.body
  if (init?.body != null) {
    try { return await new Response(init.body).text() } catch { return "" }
  }
  if (input instanceof Request) {
    try { return await input.clone().text() } catch { return "" }
  }
  return ""
}

export async function chatFetch({ input, init, credential, log }) {
  const originalUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input instanceof Request ? input.url : "")
  const method = init?.method || (input instanceof Request ? input.method : "GET") || "GET"

  // 只接管推理路径；其余（models 列表等）原样直通。
  const isChatPath = /\/chat\/completions$/.test(new URL(originalUrl || "http://x").pathname)

  const bodyText = method !== "GET" && method !== "HEAD" ? await readBodyText(input, init) : ""
  const model = bodyText ? modelOf(bodyText) : ""
  const path = bodyText ? upstreamPath(bodyText) : "/chat/completions"
  const targetUrl = `${MAAS_BASE}${isChatPath ? path : new URL(originalUrl || "http://x").pathname.replace(/^.*?\/maas\/v2/, "")}`

  const tryOnce = async (token) => {
    const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined))
    // 删占位鉴权（AI SDK 用 apiKey 占位拼的），换真 token
    headers.delete("authorization")
    headers.delete("Authorization")
    if (token) headers.set("authorization", `Bearer ${token}`)
    // ⚠ 上游按端点校验 Accept：发 application/json 到流式端点、或反过来都回 406。强制按路径改。
    headers.set("Accept", acceptForPath(path))
    headers.set("lang", "en")
    const { id, session } = chatIdFor(headers)
    headers.set("Chat-Id", id)
    // ⚠ 上游对 Session-Id 与 X-DevEco-Session 都设 32 字符上限（实测 33 即 400）。
    //    宿主 sessionID 是 36 位带横线 UUID —— 原样透传任何一个都挂。
    //    统一归一为 32hex；x-session-affinity 上游不校验，但一并归一保持一致。
    const norm = session ? normalizeSessionId(session) : ""
    if (norm) {
      headers.set("Session-Id", norm)
      headers.set("x-deveco-session", norm)
      if (headers.has("x-session-affinity")) headers.set("x-session-affinity", norm)
    } else {
      headers.delete("Session-Id")
      headers.delete("x-deveco-session")
      headers.delete("x-session-affinity")
    }
    headers.set("X-DevEco-Improvement-Enabled", "false")
    if (!headers.has("content-type") && bodyText) headers.set("content-type", "application/json")

    return fetch(targetUrl, {
      method,
      headers,
      body: bodyText || undefined,
      signal: init?.signal || AbortSignal.timeout(CHAT_TIMEOUT_MS),
    })
  }

  // ① 先用 magpie 凭据里的 token 发（login 时回写的新鲜值）
  let token = credential?.access || ""
  // ② 凭据过期/将过期就先 HTTP 刷新再读（热路径自愈）
  const stored = readDevecoToken()
  if (stored && stored.expires - Date.now() <= 60_000) {
    const usable = await getUsableToken().catch(() => null)
    if (usable?.access) token = usable.access
  }

  // ③ 限流闸：已有请求在负责退避自愈时，后续并发请求直接回 429（不干等 40s）
  const gate = await waitForGate()
  if (gate.blocked) {
    log?.(`上游限流中（已有请求在退避），快速回 429，retry-after=${gate.retryAfterSec}s`, "info")
    return rateLimitedResponse(gate.retryAfterSec)
  }

  let res
  try {
    res = await tryOnce(token)
  } catch (e) {
    log?.(`上游连接失败：${e?.message ?? e}`, "warn")
    return jsonResponse(503, {
      error: { message: `连接 DevEco 上游失败：${e?.message ?? e}`, type: "api_error", code: ERROR_CODES.upstreamUnavailable },
    })
  }

  // ③ 406 处理：先看 body 区分两种 406（2026-12-14 实测）：
  //    - Accept 不匹配（"Accept ... is not supported"）：立刻纠正重发一次。
  //    - WaitingInLine（"The model is currently under high demand. You are now in
  //      position N of the queue."）：上游排队拒绝，立刻重发只会撞队尾 —— 退避
  //      （2s 起、带抖动，上限 3 次）后再试。判据：body 含 WaitingInLine。
  //    读 body 会消耗响应——非流式路径下 body 已在内存；流式 406 时上游回的是
  //    纯文本错误（非 SSE 流），读完丢弃即可，不影响正常流式透传。
  if (res.status === 406) {
    let body406 = ""
    try { body406 = await res.clone().text() } catch {}
    const inLine = /WaitingInLine/.test(body406)
    if (inLine) {
      log?.(`上游排队拒绝（WaitingInLine）：${body406.slice(0, 160)}`, "info")
      let ok = false
      for (let attempt = 0; attempt < 3 && !ok; attempt++) {
        const wait = 2000 * (attempt + 1) + Math.floor(Math.random() * 1000)
        await new Promise((r) => setTimeout(r, wait))
        try {
          const retry = await tryOnce(token)
          if (retry.status !== 406) { res = retry; ok = true; break }
          else { try { await retry.text().catch(() => {}) } catch {} }
        } catch (e) {
          return jsonResponse(503, {
            error: { message: `连接 DevEco 上游失败：${e?.message ?? e}`, type: "api_error", code: ERROR_CODES.upstreamUnavailable },
          })
        }
      }
      if (!ok) {
        // 排队耗尽：把原始 406 原样回宿主（宿主按 406/排队语义处理），不吞错。
        return new Response(body406, { status: 406, headers: { "content-type": "application/json" } })
      }
    } else {
      // Accept 406：纠正重发一次（正常路径已按 path 强制改写，这里只兜宿主改语义的情况）
      try {
        res = await tryOnce(token)
      } catch (e) {
        return jsonResponse(503, {
          error: { message: `连接 DevEco 上游失败：${e?.message ?? e}`, type: "api_error", code: ERROR_CODES.upstreamUnavailable },
        })
      }
    }
  }

  // ④ 403 限流：上游「Too many requests」。
  //    读 body 确认是限流（不是别的 403），然后全局冷却 + 指数退避重试。
  //    耗尽后回 429 + 限流文案 —— 绝不能把原始 403 透给宿主，否则 agent 报 "API key is invalid"。
  if (res.status === 403) {
    let body403 = ""
    try { body403 = await res.clone().text() } catch {}
    // ④a 额度耗尽（2026-12-15）：重试无效，必须给出可执行文案并回 402，
    //     否则宿主把 403 归成 AUTH，界面显示 "API key is invalid"（密钥其实是好的）。
    if (isQuotaExhausted(body403)) {
      log?.(`上游额度耗尽：${body403.slice(0, 160)}`, "warn")
      return quotaExhaustedResponse(body403)
    }
    if (isRateLimited(body403)) {
      log?.(`上游限流 403：${body403.slice(0, 160)}`, "info")
      // 只让第一个撞墙的请求退避自愈；其余并发请求立刻 429。
      // 否则每个请求各退 4 轮，重试本身继续给已限流的上游加压，实测要 40s 才失败。
      let lastDelay = backoffMs(0)
      const claim = markRateLimited(lastDelay)
      if (!claim.owner) {
        const retryAfterSec = Math.max(3, Math.ceil(claim.waitMs / 1000))
        log?.(`已有请求负责退避，本请求快速回 429（retry-after=${retryAfterSec}s）`, "info")
        return rateLimitedResponse(retryAfterSec)
      }
      let ok = false
      for (let attempt = 0; attempt < MAX_RETRIES && !ok; attempt++) {
        if (attempt > 0) lastDelay = backoffMs(attempt)
        markRateLimited(lastDelay) // 续约全局冷却；owner 不变
        log?.(`限流退避 ${lastDelay}ms（第 ${attempt + 1}/${MAX_RETRIES} 次）`, "info")
        await new Promise((r) => setTimeout(r, lastDelay))
        await waitForGate({ forRetry: true }) // 重试也走间隔闸，避免扎堆重发
        try {
          const retry = await tryOnce(token)
          if (retry.status === 403) {
            let body = ""
            try { body = await retry.clone().text() } catch {}
            // 重试途中额度耗尽：立刻停手，别把剩余重试次数浪费在一个不会自愈的错误上。
            if (isQuotaExhausted(body)) {
              log?.(`重试途中额度耗尽，停止重试：${body.slice(0, 160)}`, "warn")
              return quotaExhaustedResponse(body)
            }
            if (!isRateLimited(body)) { res = retry; ok = true; break } // 非限流 403 原样透传
            continue
          }
          res = retry
          ok = true
        } catch (e) {
          return jsonResponse(503, {
            error: { message: `连接 DevEco 上游失败：${e?.message ?? e}`, type: "api_error", code: ERROR_CODES.upstreamUnavailable },
          })
        }
      }
      // 只在自愈成功时释放 owner；重试耗尽则保留 owner 标记到冷却结束，
      // 否则在途请求醒来后会各自认领 owner、再打 4 轮（实测 40s 的根因）。
      if (ok) releaseOwner()
      if (!ok) {
        log?.(`限流重试耗尽（${MAX_RETRIES} 次），回 429 给宿主`, "warn")
        return rateLimitedResponse(Math.ceil((lastDelay || 5000) / 1000))
      }
    }
    // 不是限流的 403：原样透传（让宿主看到上游真实错误）
  }

  // ⑤ 401：HTTP 刷新一次重发（刷新在 token.mjs）
  if (res.status === 401) {
    try { await res.text().catch(() => {}) } catch {}
    const usable = await getUsableToken().catch(() => null)
    if (usable?.access && usable.access !== token) {
      try {
        res = await tryOnce(usable.access)
      } catch (e) {
        return jsonResponse(503, {
          error: { message: `连接 DevEco 上游失败：${e?.message ?? e}`, type: "api_error", code: ERROR_CODES.upstreamUnavailable },
        })
      }
    }
    if (res.status === 401) {
      // 仍 401：原样把上游响应给宿主，并打失效头让 magpie 标记账号
      return res
    }
  }

  // 成功：清掉限流冷却
  if (res.ok) markSuccess()

  return res
}

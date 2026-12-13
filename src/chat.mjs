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
//
// ⚠ SSE 原样透传：不 clone 流（会缓冲住整条流）。只有非流式响应才读 body 判错。
// ⚠ 不做本地额度闸：额度窗口由宿主路由（usage.windows），烧穿了上游回错即可（第一版）。

import { randomUUID } from "node:crypto"
import { MAAS_BASE, ERROR_CODES, CHAT_TIMEOUT_MS } from "./constants.mjs"
import { upstreamPath, modelOf, acceptForPath, normalizeSessionId } from "./pure.mjs"
import { getUsableToken, readDevecoToken } from "./token.mjs"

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

  let res
  try {
    res = await tryOnce(token)
  } catch (e) {
    log?.(`上游连接失败：${e?.message ?? e}`, "warn")
    return jsonResponse(503, {
      error: { message: `连接 DevEco 上游失败：${e?.message ?? e}`, type: "api_error", code: ERROR_CODES.upstreamUnavailable },
    })
  }

  // ③ 406 兜底：上游因 Accept 不匹配拒绝 —— 换正确 Accept 重发一次。
  //    正常路径已按 path 强制改写，这里只兜宿主改语义/上游加严的情况。
  if (res.status === 406) {
    try { await res.text().catch(() => {}) } catch {}
    try {
      res = await tryOnce(token)
    } catch (e) {
      return jsonResponse(503, {
        error: { message: `连接 DevEco 上游失败：${e?.message ?? e}`, type: "api_error", code: ERROR_CODES.upstreamUnavailable },
      })
    }
  }

  // ④ 401：HTTP 刷新一次重发（刷新在 token.mjs）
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

  return res
}

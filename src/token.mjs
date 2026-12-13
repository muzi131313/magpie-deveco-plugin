// DevEco 凭据：读当前 access token；过期时 HTTP 直刷（jwToken/check），
// JWT 也过期时回退借道 `deveco run`（让 deveco CLI 自刷新，等于触发它重新登录）。
//
// 存储结构（2026-12-13 实测）：
//   ~/.local/share/deveco/auth.json  -> { deveco: { type:"oauth", expires, isRealName,
//                                                  access:  {ciphertext,iv,authTag,...},
//                                                  refresh: {ciphertext:"",...} } }
//   ~/.config/deveco/token.enc       -> {ciphertext,iv,authTag,...}  解密得 JWT（三段式）
//   ~/.config/deveco/token.dek       -> { kekId:"kek-v1", encryptedDek, iv, authTag }
//   ~/.config/deveco/keys/kek-v1.bin -> 32B 原始 KEK
//
// 解密链：KEK -(AES-256-GCM)-> DEK -(AES-256-GCM)-> 明文
//   auth.json 的 access 解出即当前 access token（136 字符一整段，非 JWT）。
//
// HTTP 刷新（实测通）：
//   GET https://cn.devecostudio.huawei.com/authrouter/auth/api/jwToken/check
//   headers: { refresh: "true", jwtToken: <JWT> }
//   -> { status:true, userInfo:{ accessToken, refreshToken, realName, ... } }
// JWT 有效期约 30 天（payload.exp 实测 2027-01-12），内嵌 access_token + refresh_token。
// 新 accessToken 直接能打推理/额度接口（已实测 queryUsageQuota 200）。
//
// ⚠ 不伪造 token：HTTP 刷新失败时借道 deveco CLI（它启动时 ensureValidToken 并落盘新值），
//    仍拿不到才如实返回旧值由上游 401 兜底报错 —— 让宿主标记账号过期，而不是无限重试假号。

import { createDecipheriv } from "node:crypto"
import { readFileSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { spawn } from "node:child_process"
import {
  DEVECO_AUTH_PATH,
  DEVECO_TOKEN_ENC_PATH,
  DEVECO_DEK_PATH,
  DEVECO_KEYS_DIR,
  STUDIO_BASE,
  REFRESH_PATH,
  ACCESS_TTL_MS,
  REFRESH_LEAD_MS,
  REQUEST_TIMEOUT_MS,
} from "./constants.mjs"

function expand(p) {
  return p.startsWith("~/") ? join(homedir(), p.slice(2)) : p
}

function loadDek() {
  const dekPath = expand(DEVECO_DEK_PATH)
  const keysDir = expand(DEVECO_KEYS_DIR)
  if (!existsSync(dekPath)) return null
  const dekEnv = JSON.parse(readFileSync(dekPath, "utf8"))
  const kekId = dekEnv.kekId || "kek-v1"
  const kekPath = join(keysDir, `${kekId}.bin`)
  if (!existsSync(kekPath)) return null
  const kek = readFileSync(kekPath)
  if (kek.length !== 32) return null
  return decryptField(kek, dekEnv)
}

function decryptField(key, env) {
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(env.iv, "base64"))
  d.setAuthTag(Buffer.from(env.authTag, "base64"))
  return Buffer.concat([
    d.update(Buffer.from(env.ciphertext || env.encryptedDek || "", "base64")),
    d.final(),
  ])
}

/** 读并解密 auth.json，返回 { access, expires, isRealName } 或 null（未登录/损坏）。 */
export function readDevecoToken() {
  try {
    const authPath = expand(DEVECO_AUTH_PATH)
    if (!existsSync(authPath)) return null

    const auth = JSON.parse(readFileSync(authPath, "utf8"))
    const rec = auth?.deveco
    if (!rec || rec.type !== "oauth" || !rec.access?.ciphertext) return null

    const dek = loadDek()
    if (!dek) return null
    const access = decryptField(dek, rec.access).toString("utf8")
    if (!access) return null

    return {
      access,
      expires: typeof rec.expires === "number" ? rec.expires : Date.now() + ACCESS_TTL_MS,
      isRealName: rec.isRealName === true,
    }
  } catch {
    return null
  }
}

/** 读 token.enc 解密得 JWT；JWT 过期（payload.exp 已过）返回 null。 */
export function readDevecoJwt() {
  try {
    const encPath = expand(DEVECO_TOKEN_ENC_PATH)
    if (!existsSync(encPath)) return null
    const dek = loadDek()
    if (!dek) return null
    const env = JSON.parse(readFileSync(encPath, "utf8"))
    if (!env?.ciphertext) return null
    const jwt = decryptField(dek, env).toString("utf8")
    if (!jwt || jwt.split(".").length !== 3) return null
    // JWT 过期检查：payload.exp（秒）
    try {
      const payload = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"))
      if (typeof payload.exp === "number" && Date.now() >= payload.exp * 1000) return null
    } catch {
      return null
    }
    return jwt
  } catch {
    return null
  }
}

/**
 * HTTP 刷新：GET jwToken/check（refresh:true + jwtToken 头）-> 新 accessToken。
 * 成功返回 { access, expires: now+TTL, isRealName }，失败返回 null。
 */
export async function refreshViaHttp() {
  const jwt = readDevecoJwt()
  if (!jwt) return null
  try {
    const res = await fetch(`${STUDIO_BASE}${REFRESH_PATH}`, {
      headers: { refresh: "true", jwtToken: jwt },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!res.ok) return null
    const j = await res.json()
    const ui = j?.userInfo
    if (!j?.status || !ui?.accessToken) return null
    return {
      access: ui.accessToken,
      expires: Date.now() + ACCESS_TTL_MS,
      isRealName: String(ui.realName) === "true",
    }
  } catch {
    return null
  }
}

let borrowing = null

/**
 * 借道 deveco CLI 刷新（兜底）：`deveco run` 启动时会 ensureValidToken（日志实证）。
 * 跑一条最便宜的请求（hi），完成后重读存储。
 * 同一时刻只借一次（并发请求共用同一次借道）。
 */
export function borrowRefresh() {
  if (borrowing) return borrowing
  borrowing = new Promise((resolve) => {
    const done = (ok) => { borrowing = null; resolve(ok) }
    let child
    try {
      child = spawn("deveco", ["run", "-m", "deveco/DeepSeek-V4.1-Flash-1017", "hi"], {
        stdio: "ignore",
        timeout: 60_000,
      })
    } catch {
      return done(false)
    }
    child.on("error", () => done(false))
    child.on("close", () => done(true))
  })
  return borrowing
}

/**
 * 拿到一个可用 token：先读存储；快过期/已过期则 HTTP 直刷，失败回退借道再重读。
 * 返回 { access, expires, isRealName } 或 null。
 */
export async function getUsableToken() {
  const cur = readDevecoToken()
  if (cur && cur.expires - Date.now() > REFRESH_LEAD_MS) return cur

  // ① HTTP 直刷（JWT 未过期时）
  const refreshed = await refreshViaHttp().catch(() => null)
  if (refreshed) return refreshed

  // ② 兜底：借道 deveco CLI（JWT 过期/网络抖动时让它自刷新并落盘新值）
  const ok = await borrowRefresh().catch(() => false)
  if (ok) {
    const fresh = readDevecoToken()
    if (fresh) return fresh
  }
  return cur
}

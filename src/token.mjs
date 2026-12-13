// DevEco 凭据读取：解密 deveco CLI 本机存储，拿到当前 access token。
//
// 存储结构（2026-12-13 实测）：
//   ~/.local/share/deveco/auth.json  -> { deveco: { type:"oauth", expires, isRealName,
//                                                  access:  {ciphertext,iv,authTag,...},
//                                                  refresh: {ciphertext:"",...} } }
//   ~/.config/deveco/token.dek       -> { kekId:"kek-v1", encryptedDek, iv, authTag }
//   ~/.config/deveco/keys/kek-v1.bin -> 32B 原始 KEK
//
// 解密链：KEK -(AES-256-GCM)-> DEK -(AES-256-GCM)-> access token 明文
//
// ⚠ refresh 字段密文为空：deveco 的 access 续期走内部 tp()（端点未公开，不静态可挖到完整拼法）。
//    本插件不复刻刷新：token 过期/将过期时，借道 `deveco run` 让 deveco 自己刷新
//    （它在启动时就会 ensureValidToken），跑完重读存储即可。借道失败则如实报错，
//    不伪造 token 蒙混（伪造的后果：上游 401，magpie 以为账号可用一直重试）。

import { createDecipheriv } from "node:crypto"
import { readFileSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { spawn } from "node:child_process"
import {
  DEVECO_AUTH_PATH,
  DEVECO_DEK_PATH,
  DEVECO_KEYS_DIR,
  ACCESS_TTL_MS,
  REFRESH_LEAD_MS,
} from "./constants.mjs"

function expand(p) {
  return p.startsWith("~/") ? join(homedir(), p.slice(2)) : p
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
    const dekPath = expand(DEVECO_DEK_PATH)
    const keysDir = expand(DEVECO_KEYS_DIR)
    if (!existsSync(authPath) || !existsSync(dekPath)) return null

    const auth = JSON.parse(readFileSync(authPath, "utf8"))
    const rec = auth?.deveco
    if (!rec || rec.type !== "oauth" || !rec.access?.ciphertext) return null

    const dekEnv = JSON.parse(readFileSync(dekPath, "utf8"))
    const kekId = dekEnv.kekId || "kek-v1"
    const kekPath = join(keysDir, `${kekId}.bin`)
    if (!existsSync(kekPath)) return null
    const kek = readFileSync(kekPath)
    if (kek.length !== 32) return null

    const dek = decryptField(kek, dekEnv)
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

let borrowing = null

/**
 * 借道 deveco CLI 刷新：`deveco run` 启动时会 ensureValidToken（日志实证）。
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
 * 拿到一个可用 token：先读存储；快过期/已过期则借道刷新后重读。
 * 返回 { token, expires, isRealName } 或 null。
 */
export async function getUsableToken() {
  const cur = readDevecoToken()
  if (cur && cur.expires - Date.now() > REFRESH_LEAD_MS) return cur
  // 过期或将过期：借道刷新（若 deveco CLI 不在 PATH，spawn 会失败 → 返回旧值由上游 401 兜底报错）
  const ok = await borrowRefresh().catch(() => false)
  if (ok) {
    const fresh = readDevecoToken()
    if (fresh) return fresh
  }
  return cur
}

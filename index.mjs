// DevEco Code（华为）for magpie —— 把 deveco CLI 的内置额度变成 magpie 的一个 provider
//
// 登录态不在 magpie 里：本机 deveco CLI 登录后，access token（30 分钟过期）存在
// ~/.local/share/deveco/auth.json（KEK->DEK->token 两层 AES-256-GCM）。
// 本插件的 login = 读并解密那份存储，把明文 token 回写给 magpie 凭据；
// loader 每次请求前重读存储校准（过期 HTTP 直刷 jwToken/check，JWT 过期才借道刷新）。
//
// ⚠ access 30 分钟一过期：JWT（~/.config/deveco/token.enc，exp 约 30 天）是续期凭据，
//    HTTP 刷新失败回退借道 `deveco run` 让 deveco 自刷新并落盘新值。
// ⚠ 额度是账号级共享池（5 亿/天，截图实测）：deveco 本身与经 magpie 的请求共用同一池。

import { randomUUID } from "node:crypto"
import { PROVIDER, PROVIDER_NAME, NPM, API_URL, ACCESS_TTL_MS, CATALOG_TTL_MS } from "./src/constants.mjs"
import { credentialOf, quotaWindow, PLACEHOLDER_KEY } from "./src/pure.mjs"
import { readDevecoToken, getUsableToken } from "./src/token.mjs"
import { staticModels, fetchLiveModels } from "./src/models.mjs"
import { fetchQuota } from "./src/api.mjs"
import { chatFetch } from "./src/chat.mjs"

const ICON = null // 无品牌图标：用宿主默认（provider.id=deveco）

export const DevecoAuthPlugin = async ({ client, magpie } = {}) => {
  const log = (message, level = "info") => {
    try { client?.app?.log?.({ service: "deveco", level, message }) } catch {}
  }

  // 目录缓存：token -> { at, models }
  const catalog = new Map()

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: NPM,
        api: API_URL,
        models: staticModels(),
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 4,
      // 提前 5 分钟尝试刷新（refresh 实现里 HTTP 直刷 jwToken/check）
      refreshLead: 300_000,

      methods: [
        {
          type: "oauth",
          label: "读取本机 DevEco 登录态",
          authorize: async () => {
            const stored = readDevecoToken()
            if (!stored) {
              return {
                type: "failed",
                error: "未找到本机 DevEco 登录态（~/.local/share/deveco/auth.json）。请先在终端跑一次 `deveco` 并登录华为账号。",
              }
            }
            return {
              url: "",
              method: "auto",
              instructions: "正在读取本机 DevEco 登录态",
              callback: async () => {
                const usable = await getUsableToken().catch(() => stored)
                const t = usable ?? stored
                return {
                  type: "success",
                  access: t.access,
                  refresh: "",
                  expires: t.expires,
                  accountId: "deveco-local",
                  isRealName: t.isRealName,
                }
              },
            }
          },
        },
      ],

      // 续期：HTTP 直刷 jwToken/check（JWT 未过期时）；JWT 过期回退借道 deveco CLI。
      // 都刷不到就如实返回 undefined，让宿主标记账号过期，不伪造 token 蒙混。
      async refresh() {
        const usable = await getUsableToken().catch(() => null)
        if (!usable) return undefined
        return {
          access: usable.access,
          refresh: "",
          expires: usable.expires,
          accountId: "deveco-local",
          isRealName: usable.isRealName,
        }
      },

      async loader(getAuth, provider) {
        const auth = await getAuth()
        const credential = credentialOf(auth)
        if (!credential) return {}

        return {
          baseURL: API_URL,
          // AI SDK 会用它发 Authorization: Bearer <apiKey>，我们在 fetch 里删掉换真 token。
          apiKey: PLACEHOLDER_KEY,
          async fetch(input, init) {
            const fresh = await getAuth()
            const current = credentialOf(fresh) ?? credential
            return chatFetch({ input, init, credential: current, log })
          },
        }
      },

      // 额度：queryUsageQuota -> userHourly 共享池窗口（5 亿/天）。
      async usage(getAuth, provider) {
        const auth = await getAuth()
        const credential = credentialOf(auth)
        if (!credential) return { error: "未登录", windows: [] }

        const usable = await getUsableToken().catch(() => null)
        const token = usable?.access || credential.access
        try {
          const payload = await fetchQuota(token)
          const win = quotaWindow(payload)
          if (!win) return { windows: [] }
          return { windows: [win] }
        } catch (e) {
          log(`额度查询失败：${e?.message ?? e}`, "warn")
          return { error: `额度查询失败：${e?.message ?? e}`, windows: [] }
        }
      },
    },

    provider: {
      id: PROVIDER,
      name: PROVIDER_NAME,

      async models(provider, { auth } = {}) {
        const fallback = staticModels()
        const credential = credentialOf(auth)
        if (!credential) return fallback

        const hit = catalog.get(credential.access)
        if (hit && Date.now() - hit.at < CATALOG_TTL_MS) return hit.models

        const live = await fetchLiveModels(credential.access).catch(() => null)
        if (!live) return fallback
        catalog.set(credential.access, { at: Date.now(), models: live })
        return live
      },
    },

    // 每请求补头：会话 id（便于上游/日志关联，Chat-Id 由 chatFetch 内部处理）。
    "chat.headers": async (input, output) => {
      const id = input?.model?.providerID ?? input?.provider?.info?.id
      if (id !== PROVIDER || !input?.sessionID) return
      output.headers["x-deveco-session"] = String(input.sessionID).slice(0, 128)
    },
  }
}

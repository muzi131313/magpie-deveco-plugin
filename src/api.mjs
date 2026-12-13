// DevEco · 上游只读接口（额度 / 账号）

import { STUDIO_BASE, REQUEST_TIMEOUT_MS } from "./constants.mjs"
import { randomUUID } from "node:crypto"

/** 每日额度：POST /sse/codeGenie/queryUsageQuota，body "{}"，头同推理。 */
export async function fetchQuota(token) {
  const res = await fetch(`${STUDIO_BASE}/sse/codeGenie/queryUsageQuota`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Chat-Id": randomUUID().replace(/-/g, ""),
      lang: "en",
    },
    body: "{}",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`queryUsageQuota HTTP ${res.status}`)
  return res.json()
}

// DevEco 模型目录：静态表（modelConfig 实测快照）+ 活目录拉取。
//
// modelConfig 响应（2026-12-13 实测）：
//   { code:200, body:{ version:19, inner_models:[{ protocol:"openai", group_name:"mep",
//       model_configs:[ {id, model_id, thinking_mode, input_modalities, context_window,
//                        output, reasoning_effort:"{...}", tool_call_mode} ] } ] } }
// outer_models 为空。只认 protocol=openai 的组。
//
// ⚠ 只把 model_id 原样当模型 id（GLM-5.3 / DeepSeek-V4.1-Flash-1017），
//    body.model 必须填这个裸名，上游认它（实测：clone 名也能通，但 glass 名是官方口径）。
//    静态表是兜底：未登录时也得有模型可选，否则 magpie 显示 "0 models"。

import { STUDIO_BASE, API_URL, NPM, PLUGIN_VERSION } from "./constants.mjs"

// 静态快照（context/output 取自 modelConfig 实测）。
const STATIC = [
  { id: "DeepSeek-V4.1-Flash-1017", name: "DeepSeek V4.1 Flash", context: 1048576, output: 131072, reasoning: true, toolCall: true, images: true, video: true },
  { id: "GLM-5.3", name: "GLM-5.3", context: 170000, output: 32000, reasoning: true, toolCall: true, images: false, video: false },
]

const EFFORTS = ["low", "high", "max"]

function modelShape(m, api) {
  return {
    id: m.id,
    name: m.name ?? m.id,
    reasoning: m.reasoning ?? false,
    toolCall: m.toolCall ?? true,
    attachment: m.images ?? false,
    modalities: {
      input: [ ...(m.images ? ["image"] : []), ...(m.video ? ["video"] : []) ].length ? ["text", ...(m.images ? ["image"] : []), ...(m.video ? ["video"] : [])] : ["text"],
      output: ["text"],
    },
    limit: { context: m.context ?? 32768, output: m.output ?? 8192 },
    cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
    ...(m.reasoning ? { efforts: EFFORTS, defaultEffort: "high" } : {}),
    provider: { npm: api.npm, api: api.url },
  }
}

export function staticModels() {
  const out = {}
  for (const m of STATIC) out[m.id] = modelShape(m, { url: API_URL, npm: NPM })
  return out
}

/** 拉活目录；失败返回 null（调用方回退静态表，不抛）。 */
export async function fetchLiveModels(token) {
  try {
    const url = `${STUDIO_BASE}/codeGenie/modelConfig?localVersion=0&pluginVersion=${PLUGIN_VERSION}`
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) return null
    const j = await res.json()
    const groups = j?.body?.inner_models
    if (!Array.isArray(groups)) return null
    const out = {}
    for (const g of groups) {
      if (g?.protocol !== "openai") continue
      for (const c of g.model_configs ?? []) {
        const id = c?.model_id
        if (typeof id !== "string" || !id) continue
        out[id] = modelShape(
          {
            id,
            name: id,
            context: typeof c.context_window === "number" ? c.context_window : undefined,
            output: typeof c.output === "number" ? c.output : undefined,
            reasoning: c.thinking_mode === "on" || c.thinking_mode === "configurable",
            toolCall: c.tool_call_mode !== "none",
            images: Array.isArray(c.input_modalities) && c.input_modalities.includes("image"),
            video: Array.isArray(c.input_modalities) && c.input_modalities.includes("video"),
          },
          { url: API_URL, npm: NPM },
        )
      }
    }
    return Object.keys(out).length ? out : null
  } catch {
    return null
  }
}

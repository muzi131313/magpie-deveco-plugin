# magpie-plugin-deveco-auth

把 **DevEco Code（华为）CLI 的内置每日额度**变成 magpie 的一个 provider，
让 Claude Code / Codex / dsh 等任意 agent 都能用 `deveco/<model>` 这个模型。

## 它是什么

- 额度：华为账号级共享池，`queryUsageQuota` 实测 5 亿/天（所有模型共用一池，00:00 重置）。截图里的数字就是这个池。
- 模型（modelConfig 下发）：`GLM-5.3`、`DeepSeek-V4.1-Flash-1017`（小模型），另有 `Qwen3_5_397B_A17B_w8a8_single`（工具任务专用，不进对话目录）。
- 上游：OpenAI 兼容。流式 `POST /sse/codeGenie/maas/v2/chat/completions`（body 必须 `stream:true`），非流式走 `/no-stream/chat/completions`。模型名只认 body 的 `model` 字段，路径里没有模型段。

## 登录态

本插件**不做独立 OAuth 登录**。它读 deveco CLI 本机已登录的存储：

```
~/.local/share/deveco/auth.json   access/refresh 密文 + expires + isRealName
~/.config/deveco/token.enc        JWT 密文（exp 约 30 天，内嵌 access_token + refresh_token）
~/.config/deveco/token.dek        DEK 密文（KEK 加密）
~/.config/deveco/keys/kek-v1.bin  32B KEK
```

解密链：KEK →(AES-256-GCM)→ DEK →(AES-256-GCM)→ 明文。
在 magpie 里点「读取本机 DevEco 登录态」完成登录；access token 30 分钟过期，
插件用 JWT 调华为 `jwToken/check`（`refresh: true` 头）HTTP 直刷换新 access；
JWT 过期则回退借道 `deveco run`（它启动时自刷新并落盘新值）。刷不到就如实
标记过期，不伪造凭据。

前置要求：终端里能跑 `deveco`（`@deveco/deveco-code`），且已登录华为账号（需实名）。

## 安装

```bash
magpie plugin add /path/to/magpie-deveco-plugin
# 或把本目录登记进 ~/.config/magpie/plugins.json + plugins/package.json 后，
# 删宿主快照 ~/.cache/magpie/plugin-host/host-*.js 并重启 magpie
```

然后在 magpie 里为目标 agent 勾选 `deveco` provider 的模型（`magpie visible <agent> deveco`）。

## 注意

- 与 deveco 本身**共享同一个账号池**，两边同时跑会互相消耗 5 亿/天。
- 上游按**单位时间请求数**限流（403 Too many requests，与额度无关）。插件 0.3.0 起会自动退避自愈；并发时只有一个请求重试，其余立刻收到 429 + `retry-after`，宿主应按该值退避后重试，不要误判成 key 失效。
- 改源码必须 bump `package.json` 的 `version` 并删宿主快照，否则跑的是旧代码
  （magpie 把插件打包成快照，重启只复用快照——本机实测坑）。

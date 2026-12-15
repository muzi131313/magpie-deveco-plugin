# CHANGELOG

## 0.1.0（2026-12-13）

首版：

- 凭据：读 deveco 本机存储（KEK→DEK→access 两层 AES-256-GCM），点一次登录回写到 magpie。
- 请求接管：路径按 body.stream 改写（流式 `/chat/completions`、非流式 `/no-stream/chat/completions`），注入 `authorization/lang/Chat-Id/X-DevEco-Improvement-Enabled`，401 时借道 `deveco run` 刷新一次重发。
- 额度：`queryUsageQuota` 的 `userHourly` 共享池映射为每日窗口。
- 目录：静态表兜底 + `modelConfig` 活目录（protocol=openai 组）。

已知限制：access 30 分钟过期，refresh 密文为空、续期端点未公开，第一版靠借道 deveco CLI 刷新。

## 0.2.0（2026-12-13）

- 续期改为 HTTP 直刷：读 `~/.config/deveco/token.enc` 解密 JWT（exp 约 30 天），调华为 `jwToken/check`（`refresh: true` + `jwtToken` 头）换新 accessToken。实测返回的新 token 可直接打推理/额度接口。
- JWT 过期/网络失败时回退借道 `deveco run`（原逻辑保留作兜底）。

## 0.2.1（2026-12-13）

- 修复 WorkBuddy 使用 deveco 模型直接失败（406）：华为 MaaS 按端点校验 `Accept`，流式只认 `text/event-stream`、非流式只认 `application/json`，错配回 406。插件之前原样透传宿主的 `Accept: application/json`，流式必挂。现按路径强制改写 Accept，并对 406 做一次纠正重试兜底。

## 0.2.2（2026-12-13）

- 修复 WorkBuddy 406 修好后紧接着的 400「Session-Id is too long」：上游 Session-Id 上限 32 字符，WorkBuddy 的 36 位带横线 UUID 原样透传必超。现哈希成 32 位 hex（亲和不丢），`x-deveco-session` 截断放宽到 512。

## 0.2.3（2026-12-13）

- 修复同根因的第二个头：上游对 `X-DevEco-Session` 同样设 32 字符上限（`x-session-affinity` 不校验）。0.2.2 只归一了发出的 `Session-Id`，宿主透传的 `x-deveco-session` 原头仍超长被上游拒（400「X-DevEco-Session is too long」）。现三个会话头统一归一为同一 32hex 值，无会话时全删。

## 0.2.4（2026-12-14）

- 识别上游排队拒绝 `WaitingInLine`（406 系列，文案 "currently under high demand... position N of the queue"，与 Accept 406 区分开了）：退避（2s 起带抖动，上限 3 次）后重发；3 次仍排队则原样回 406 给宿主，不吞错。之前 406 一律立刻重发，排队时只会撞队尾。

## 0.2.5（2026-12-14）

- 修正额度窗口字段语义：`amount` 明确为**剩余量**（与 loomy 的 windowsOf 约定一致），`display` 改为「剩余 / 总量 token 剩余」，与 `used`（百分比）和 `amount`/`limit` 三者自洽。之前 `display` 写的是已用量、`amount` 填剩余量，界面「剩余」与文案对不上。

## 0.3.0（2026-12-14）

- **403 限流保护**（新文件 `src/throttle.mjs`）：上游回 `403 Too many requests. Please retry later or set up a custom model.` 时，做全局冷却 + 指数退避重试（1s→2s→4s→8s，带 0~40% 抖动，最多 4 次）；耗尽后回 **429 + `rate_limited` 文案 + retry-after**，不再把原始 403 透给宿主。
  - 起因：dsh 的 184 步 agent 循环连续打请求触发上游单位时间限流，403 被宿主标成 AUTH 错误、界面报「API key is invalid」，整轮任务失败。实测额度并未耗尽（当时仅 80%）。
  - **单 owner 退避**：并发下只让第一个撞 403 的请求负责退避自愈，其余请求在闸口或 403 分支立即回 429（retry-after ≥3s）。否则每个请求各退 4 轮：6 并发实测 30 次上游请求、45s 后才有 2 个 429；现在 5 次上游请求、其余请求 1s 内失败。
  - 全局冷却（进程级 `cooldownUntil`）+ `MIN_GAP_MS=300` 最小请求间隔闸（`waitForGate`），并在每次睡醒后**重查**冷却，避免先卡在间隔上的请求醒来绕过冷却。
  - 自愈成功后 `markSuccess()` 清冷却并开 2.5s 保护期，让在途并发请求快速失败而不是一起重发；重试耗尽则保留 owner 到冷却结束。
  - 实测：3 次 403 后恢复 → 1 个 200 + 5 个 429（retry-after=3s），全程 8.2s；持续 403 → 全部 429，仅 5 次上游调用，17.8s 后 owner 返回 retry-after=10s。

## 0.3.1（2026-12-15）

修复：额度耗尽被误报成「API key is invalid」。

- **现象**：dsh 会话里 DevEco 模型报红字 `API key is invalid`（AUTH），但密钥其实是好的。
- **根因**：免费额度用完后上游返回 **403 + QuotaExhausted**（形如 `You have used up your free quota
  for the current cycle (used 500674534 tokens)... reset at 2026-12-16 00:00:00`）。
  旧代码的 403 分支只认 `isRateLimited`（Too many requests），额度耗尽被判「非限流 403」原样透传；
  宿主把 403 统一归类为 AUTH 类错误，界面就显示成密钥失效。
- **修法**：`throttle.mjs` 新增 `isQuotaExhausted()` 与 `quotaExhaustedResponse()`；
  `chat.mjs` 的 403 分支优先判定额度耗尽，命中即回 **402 `quota_exhausted`**
  （402 语义是计费/额度问题，宿主不会误判成 AUTH），文案带上游原文的已用 tokens 与重置时间。
  重试路径里也加了同样判定 —— 途中撞额度耗尽立即停手，不再浪费剩余重试次数。
- **验证**：用真实上游 403 body 实测，识别正确、限流 403 不误判、普通文本不误判，
  返回文案：`已用 500674534 tokens。额度将于 2026-12-16 00:00:00 自动重置。`

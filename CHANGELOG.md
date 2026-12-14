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

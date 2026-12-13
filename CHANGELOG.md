# CHANGELOG

## 0.1.0（2026-12-13）

首版：

- 凭据：读 deveco 本机存储（KEK→DEK→access 两层 AES-256-GCM），点一次登录回写到 magpie。
- 请求接管：路径按 body.stream 改写（流式 `/chat/completions`、非流式 `/no-stream/chat/completions`），注入 `authorization/lang/Chat-Id/X-DevEco-Improvement-Enabled`，401 时借道 `deveco run` 刷新一次重发。
- 额度：`queryUsageQuota` 的 `userHourly` 共享池映射为每日窗口。
- 目录：静态表兜底 + `modelConfig` 活目录（protocol=openai 组）。

已知限制：access 30 分钟过期，refresh 密文为空、续期端点未公开，第一版靠借道 deveco CLI 刷新。

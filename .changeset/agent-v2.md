---
"@tracespider/core": minor
---

Agent root-cause context and GitHub Actions runner types.

- `formatAiContext()` takes an optional fifth argument, `extras`, with `replay`, `introduced` (the release and commit where the issue started, and the release before it), and `attempts` (earlier fix jobs and their outcome). The log adds "Where it started" and "Previous fix attempts" sections, and asks agents to find the root cause first.
- New types `AiContextExtras`, `AiIntroducedContext`, and `AiFixAttempt`.
- Project agent settings add `runner` (`local` or `github`), the `analysis` mode, `resolveOnMerge`, and `github` (`repository`, write-only `token`, `eventType`, `apiUrl`).
- `AgentRun` adds `runner`, `analysis`, `pr_state`, `pr_merged_at`, and `external_url`.

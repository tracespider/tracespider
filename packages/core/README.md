# @tracespider/core

TraceSpider 的共享事件协议和诊断工具，由 `@tracespider/sdk` 自动安装。包含事件类型、异常解析、脱敏、Issue 指纹和 AI 复现上下文格式化。

通常业务应用只需安装：

```bash
npm install @tracespider/sdk
```

只有构建自定义采集器或 TraceSpider 集成时才需要直接使用此包。它采用 ESM，提供 TypeScript 类型声明，并以 MIT 许可证发布。

# coding-to-video-agent

可嵌入设计主 Agent 的 Coding-to-Video 子 Agent：用确定性代码生成可控、可编辑、可验证的视频（支持 Web2D / WebGL3D、Audio-First 音画同步、CRDT 画布变量双向协同、MP4 / 透明 WebM 导出、MCP Server 与 Tempo 风格评测系统）。
快速体验：`npm install && npm test && npm run dev`（打开 `http://127.0.0.1:4177` 实时预览与导出），或 `npm run eval` 运行 8 题基准评测集。

## 核心架构（M1–M7）

- **M1 协议与上下文装配** (`src/modules/m1-context-adapter.ts`)：租户/资产树三层鉴权、Brand Kit 渐进加载与 CRDT `HumanEditDiff` Catch-up。
- **M2.5 Audio-First 管线** (`src/modules/m25-audio-pipeline.ts`)：先生成旁白词级时间戳与 120BPM 拍点，再反推场景切点；支持本地合成配音并混音进 MP4。
- **M2 思考分档规划器** (`src/modules/m2-spec-planner.ts`)：通过 `LlmProvider`（DeepSeek / OpenAI / 离线规则基线）按 `fast / standard / pro` 分档规划 `TimelineSpec` 并路由引擎。
- **M3 多引擎确定性代码生成** (`src/modules/m3-codegen-engine.ts`, `src/modules/m3-webgl3d-engine.ts`, `src/registry/components.ts`)：支持 `Engine-Web2D`（11 个预验动效组件）与 `Engine-WebGL3D`，统一遵守 `window.__seekTo(t)` 与 `window.__applyVars(vars)` 契约。
- **M4 三级校验与有界自愈** (`src/modules/m4-verifier.ts`)：L1 静态契约 Lint（禁 `Date.now` / `Math.random` / 定时器 / 运行时 `fetch`）+ L2 Headless Chromium 安全区/黑屏检测 + L3 VLM 关键帧审查，最多 3 轮自愈。
- **M5 并行分片渲染器** (`src/modules/m5-renderer.ts`)：多 Chromium Page 分片并行出帧 + FFmpeg 封装 H.264 MP4（含 AAC 音轨）与 VP9 透明通道 WebM（Alpha）。
- **M6 CRDT 画布桥接** (`src/modules/m6-crdt-bridge.ts`)：零 LLM 成本修改文案/品牌色，Agent 二改自动保留人工精修。
- **M7 计费账本** (`src/modules/m7-credit-ledger.ts`)：Credit 预冻结、幂等结算与失败自动退款。

## 常用命令

```bash
cp .env.example .env      # 按需配置 DEEPSEEK_API_KEY 或 OPENAI_API_KEY
npm run build             # TypeScript 编译
npm test                  # 10 项单元测试（含状态机、ACL、L1、CRDT、MCP、Provider、评分器）
npm run eval              # 运行 8 题离线基线评测（SQLite 落库）
npm run eval:live         # 使用 DeepSeek / OpenAI 运行在线模型评测
npm run demo              # 端到端导出 Web2D（含配音 + 透明 WebM）与 WebGL3D MP4
npm run dev               # 启动交互式 CRDT 画布预览与 Dual-Entry HTTP API (:4177)
npm run mcp               # 启动标准 JSON-RPC 2.0 stdio MCP Server
```

## License

MIT

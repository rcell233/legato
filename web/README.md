# Legato Web Frontend

React + TypeScript + Vite 前端应用，以及零依赖生产静态与媒体代理服务器（`serve-prod.mjs`）。

## 本地开发

```bash
cd web
npm install
npm run dev
```

默认监听 `http://localhost:5288`，并将 `/api`、`/media`、`/ws` 代理至 `API_TARGET`（默认 `http://127.0.0.1:8780`）。

## 生产构建与运行

```bash
cd web
npm run build
SCORE_LIB_DATA_DIR=../data API_TARGET=http://127.0.0.1:8780 node serve-prod.mjs
```

`serve-prod.mjs` 特性：
- 内存缓存 Brotli / Gzip 压缩静态资源（`web/dist`）
- 直接从 `SCORE_LIB_DATA_DIR` 零拷贝流式分发 `/media/*`（支持 HTTP 206 Range 与 ETag），缓存未命中时回落至 FastAPI
- 透明代理 `/api/*` 与 `/ws/*`（含 WebSocket Upgrade）

## 主要页面

| 路由 | 说明 |
|---|---|
| `/library` | 曲库管理、目录扫描、本地上传、状态与难度筛选 |
| `/library/segments` | 精选乐段检索（按段落、难度、BPM、音域与技巧标签） |
| `/repertoire` | 练曲进度、练习热力日历与复习提醒 |
| `/repertoire/:id` | 单曲进度与段落 × 速度掌握矩阵 |
| `/songs/:id` | 练习播放器（Verovio 五线谱、伴奏/原曲/MIDI 音源、变速变调、A-B 循环、Web MIDI 实时判定） |
| `/report/:id` | 练习报告与节奏/音准偏差分析 |
| `/transcription/:id` | 转谱结果查看（多轨 MIDI 卷帘、和弦与段落时间线） |
| `/calibration` | 音频输出与 MIDI 输入延迟校准 |
| `/settings` | 乐器移调、MIDI 设备、局域网 HTTPS 指引与主题切换 |

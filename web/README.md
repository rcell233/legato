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
| `/library` | 可练习曲库、扫描、上传、调号与难度筛选 |
| `/tasks` | 转谱队列与任务管理 |
| `/library/segments` | 精选乐段检索（按段落、难度、BPM、音域与技巧标签） |
| `/repertoire` | 练曲进度、练习热力日历与复习提醒 |
| `/repertoire/:id` | 单曲进度与段落 × 速度掌握矩阵 |
| `/songs/:id` | 练习播放器、乐谱、原曲 / 伴奏 / MIDI、变速变调、A-B 循环、麦克风与 MIDI 评测 |
| `/repertoire/history` | 练习历史、输入来源、错音与节奏复盘 |
| `/transcription/:id` | 转谱结果查看（多轨 MIDI 卷帘、和弦与段落时间线） |
| `/calibration` | 按当前演奏输入单独校准延迟 |
| `/settings` | MIDI / 麦克风 / 仅听谱、试音、记谱移调、设备与主题设置 |

## 麦克风练习与测试

使用 HTTPS 或 localhost，戴耳机并在当前页面主动开启拾音。单音检测和设备偏好在浏览器中处理。切换页面或进入后台会释放设备。详见[原声乐器与麦克风练习](../docs/13-原声乐器与麦克风练习.md)。

在 `web/` 执行 `npm run test:input` 可运行基频、起音、换音、静音与播放时间映射测试。测试只使用内存中的数值样本，不访问音频设备。

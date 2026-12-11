# 轮滑赛终点录像双机位复核席

裁判复核席：并看终点**正面（红标）**与**侧面（蓝标）**两路录像，在给定比赛帧停看、前后换点、签发双机位复核凭证；凭证可随时重新打开签发时的两张实际画面。

本轮在复核席内新增**终点证据慢放**：以随题正面/侧面 16 个比赛时点（比赛帧 6–21）为同一条时间轴，支持顺放、倒放、暂停、逐帧核对与时点直达；所有操作都从**上一次真正画到画布上的时点**继续，暂停/换向会作废旧命令队列，绝不补画旧画面。侧面时点 **9、10 素材缺失**，在所属时刻显示明确空缺（斜纹底 + “缺帧”），不以相邻帧冒充。

技术栈：React 19 + TypeScript + Vite，纯前端静态站点（`dist/` 可任意静态托管，含 nginx/Docker 配置）。

## 本地启动

```bash
npm ci
npm run dev        # 开发模式，http://127.0.0.1:5173
```

生产构建与本地预览：

```bash
npm run build      # 产出 dist/（public/ 下的录像与慢放素材原样拷贝）
npm run preview    # 或：python3 -m http.server 8765 --bind 127.0.0.1 --directory dist
```

## Docker 一键启动

```bash
docker compose up --build    # 之后访问 http://localhost:8080
```

或 `docker build -t skating-finish-review . && docker run -p 8080:80 skating-finish-review`。
镜像为多阶段构建：Node 22 执行 `npm ci` + `npm run build`，nginx 托管 `dist/`（gzip 与缓存策略见 `nginx.conf`；`try_files ... /index.html` 支持 SPA 与 `/motion/` 静态入口）。

## 测试账号

本题无账号体系：复核席面向单席裁判，打开即用，无登录态。核对帧缓存按“轮”保存在页面内存；已签凭证保存在浏览器 `localStorage`，刷新后仍可打开。

## 页面与操作

### 双机位核对席（原有）

- 顶部按钮选择核对点（比赛帧 8 / 10 / 12 / 32 / 46 / 70，从 0 起计，24 帧/秒）；`←`/`→` 前后换点，数字键 `1`–`6` 直达。
- 两路画面均取自对应比赛帧并逐帧自校验（底边七格明暗条解出的帧号须等于请求帧、左上色标须匹配机位），校验通过才显示“✓ 已校验”。
- **两路齐备且校验通过才可签发**；任一路未覆盖该时点（如侧面机位在帧 63 后已停录）时只能单路查看，签发按钮禁用。
- 签发后凭证出现在“已签凭证”列表，可重新打开签发时的两张实际画面；`结束本轮，开始新一轮复核` 清空本轮帧缓存重新核验（已签凭证保留）。

### 终点证据慢放（本轮新增，`#slowmo`）

- 时间轴为随题 16 个比赛时点 **6–21**，慢放节拍 **6 时点/秒（约 166.7 ms/点）**；两个机位各一块 320×180 画布同步推进。
- 控件：`▶ 顺放`（初始/结束时从帧 6 开始完整 16 点；暂停后从当前真实画面继续）、`↺ 从首点重播 6→21`、`◀ 倒放`（从当前已显示帧向小帧号回退）、`❚❚ 暂停`、`逐帧核对 ▸` / `◂ 上一时点`（焦点在慢放区内时 `→`/`←` 同样逐帧），下方 16 个时点按钮可直达；侧面缺帧时点（9、10）按钮带红色“缺”标记。
- **缺帧语义**：清单 `public/slowmo/manifest.json` 登记每机位可用帧与 SHA-256；侧面 9、10 无素材，播放到该时点时侧面画布绘制空缺，记录 `missing:true / decoded:null`，正面照常显示。
- **取消与锚点**：单一自调度节拍链 + 命令世代号（epoch）；新命令 `clearTimeout` 并使在途取帧在落笔前失效，保证“暂停或换向后不再画出旧命令排队的画面”；`index` 只在一笔画面真正绘制后推进，因此倒放/逐帧永远从实际可见帧继续。
- **解码备用池上限 6 张完整画面**（`src/slowmo/engine.ts` 的 `DecodedFramePool`）：LRU 淘汰、当前双机位画面固定并计入占用；带解码超时与重试，避免快速切换时个别解码挂起。面板实时显示 `resident/6、峰值、累计解码、最近/当前世代最大间隔`。
- **验收钩子**：`window.motionState()` 返回兼容随题 `/motion` 样例的 `{ displayed, peak, decodes, ... }`（`displayed` 为正面逐笔记录，另有 `displayedFront/displayedSide/ticks/pool`）；`window.__slowMo.getSnapshot()` 返回完整快照。每次绘制后引擎立即回读底边七格条帧号与角点色标写入记录。
- 另有独立静态入口 **`/motion/`**（`public/motion/index.html` + `motion.js`，不依赖构建），以同一套语义驱动 `/slowmo/` 素材，保留随题样例的 `#start/#reverse/#pause/#step/#label` 与 `window.motionState` 契约，可直接用任意静态服务器打开。

## 素材来源

随题附件 `/task-input/fixture.zip`（复现说明见包内 `README.md`）中的合成赛场素材：

- `public/match/`：双机位 `index.json` 与 whole/block/short 复核片段（原包 `public/match/` 原样收录；工作区基线仅含索引，已从附件补入全部片段）。
- `public/slowmo/`：16 个终点时点（6–21）双机位 320×180 画面，取自附件 `public/strip/` 的 `front-<n>.png`（与 E1 正面赛包逐字节一致）与 `side-<n>.png`（与 E2 侧面赛包逐字节一致）；侧面序列在附件 `stills.json` 中即缺少 9、10（无 `side-9.png/side-10.png`）。`manifest.json` 记录每文件字节数与 SHA-256。

## 验证方式

### 自动验收（本环境实际执行）

`e2e/` 内有两套 Playwright 脚本（依赖已在 `e2e/package.json` 声明，`cd e2e && npm ci` 后可用；本机已装 Playwright 1.49.1 与缓存 Chromium）。

1. 双机位核对席回归（4 Mbps + 100 ms RTT 节流静态服务器，空缓存 Chromium，S1–S5 共 22 项）：

```bash
cd e2e && npm run verify
```

2. 终点证据慢放验收（CDP `Emulation.setCPUThrottlingRate=4` 的四倍 CPU 降速 Chromium + 本地静态服务，三场景 + 独立入口共 40 项）：

```bash
cd e2e && npm run verify:slow
# 可选：SLOW_THROTTLE=1 SLOW_PORT=8912 npm run verify:slow  # 再叠加 4Mbps 网络节流（超出题目规定的 CPU 降速条件，仅作压力观察）
```

`slow-verify.mjs` 双轨取证：注入补丁记录 `drawImage/fillText` 的**真实落笔**并用底边七格条独立解码帧号；同时读取 `window.motionState()` 的 tick/draw/pool 遥测。覆盖：

- **T1 连续顺放 16 点**：帧序必须为 6..21；侧面恰在 9/10 出现空缺事件；点击后首幅正确画面 ≤500 ms；同一运行任意相邻正确更新 ≤260 ms；备用池峰值 ≤6（rAF 采样与钩子一致，当前帧计入）。
- **T2 刚起播就倒回**：T2a 同一次求值内同步点击顺放+倒放，旧世代零落笔；T2b 走过至少一点后倒放，断言以“倒放点击当下真实锚点”为起点连续递减到 6，换向后旧顺放世代零新增 tick、像素日志无超过锚点的旧帧。
- **T3 缺帧旁反复暂停/换向/逐帧**：从 8 逐帧穿过 9、10 再到 11，随后 15 次随机短间隔压力操作；所有 tick 的空缺标记与清单严格一致（无邻帧冒充），补丁空缺落笔数与钩子缺帧笔数一致；最终命令世代的帧正确；静置 1.2 s 无迟到绘制；池峰值 ≤6。
- **T4 `/motion/` 独立入口**：同样的 16 点顺序/空缺/时序/池上限与缺帧时点条标记。

机器可读指标写入 `e2e/slow-report.json`。

### 本环境实测结论（2026-12-11，容器内 Node 22.14 / Playwright 1.49.1 / Chromium，CDP 4× CPU 降速）

- `npx tsc --noEmit` 通过；`npm run build` 通过（gzip 后 JS ≈ 67 KB）。
- `npm run verify`（S1–S5）：**22/22 通过**（池加固后的最终代码复跑）：首次可签发（点 8）**1178 ms**（要求 ≤2 s）；返回已核对点 8/46 两路呈现 **52 ms / 79 ms**（要求 ≤450 ms）；S2 仅请求 5 个约定 short 片段、无 whole/block；S5 单点场景每路仅收 8 帧。
- `npm run verify:slow`：**40/40 通过**。代表性一轮（`e2e/slow-report.json`）：
  - T1 点击→首帧 **17 ms**（限 500）；16 tick 相邻间隔 min/avg/max = **159.4 / 166.6 / 172.9 ms**（限 260），独立像素落笔轨道最大 187.0 ms；16 点跨度 **2500 ms**，与 15×(1000/6) 标称完全一致；池 hook 峰值 = rAF 采样峰值 = 结束驻留 = **6**。
  - T2a 同步双点后落笔事件 0、最终双机位帧 6；T2b 锚点 7 时倒放序列 `[6]`，倒放首笔 228 ms，旧世代零新增，池峰值 6。
  - T3 逐帧到缺帧 9/10 时延 61/62 ms；压力序列中空缺落笔与钩子记录一一对应（该轮 4 次），最终 seek 11 世代正确，静置无追加；池峰值 6。
  - T4 `/motion/`：首帧 7 ms、最大间隔 177.3 ms、缺帧按钮 2 个、池峰值/结束驻留均 6。
- 额外压力观察：在 4× CPU 降速之上再叠加 `e2e/serve.mjs` 的 4 Mbps+100 ms 网络节流时，132 KB/帧的 PNG 经共享令牌桶传输会使 T1 相邻间隔放宽到约 1.0 s（网络受限，非 CPU 条件）；顺序、空缺、取消与池上限仍全部正确。题目规定的验收条件为“四倍 CPU 降速的 Chromium、每秒六个比赛时点”，上述 40/40 即在此条件 + 本地静态服务下取得。
- 本容器无 `docker` CLI，镜像构建未在该容器内实际执行；Dockerfile 与本地构建使用同一组命令（`npm ci` + `npm run build`，Node 22），产物由 nginx 托管，`.dockerignore` 未排除 `public/` 素材。

### 手动验证

1. `npm run build` 后用任意静态服务器托管 `dist/`（或 `docker compose up`）。
2. 首页底部“终点证据慢放”：打开即停在帧 6（正面红标、侧面蓝标）；点“顺放”应按约 167 ms/点走到 21，到 9、10 时侧面显示红色“缺帧”空缺而非上一帧。
3. 播放中点“暂停”画面立即停在当前真实帧；点“倒放”从该帧回退；点“逐帧核对”每次只前进一个时点；连续快速点暂停/换向不应出现旧画面。
4. 直接访问 `/motion/` 可体验同一套独立实现；DevTools 控制台执行 `motionState()` 可查看帧记录、时间戳与池峰值。

## 目录结构

```
├── index.html / vite.config.ts / tsconfig.json
├── src/
│   ├── main.tsx              入口（StrictMode）
│   ├── App.tsx               核对点导航、轮次管理、凭证列表（localStorage）、挂载慢放席
│   ├── review.tsx            双机位核对席：取帧视图、签发门槛、凭证视图
│   ├── video.ts              录像片段懒加载、比赛帧→本机时间换算、七格条/色标自校验
│   ├── slowmo/
│   │   ├── engine.ts         慢放引擎：节拍调度、世代取消、缺帧空缺、有界解码池、遥测钩子
│   │   └── SlowMotionReview.tsx  慢放席 React 面板（双画布/控件/时点条/占用读数）
│   └── style.css
├── public/
│   ├── match/                随题双机位录像与 index.json（short/block/whole 片段）
│   ├── slowmo/               16 时点双机位 PNG + manifest.json（含 sha256、侧面缺帧登记）
│   └── motion/              独立静态慢放入口 index.html + motion.js（/motion/）
├── e2e/
│   ├── serve.mjs             4 Mbps + 100 ms RTT 节流静态服务器 + traffic.jsonl
│   ├── verify.mjs            S1–S5 双机位核对席验收（22 项）
│   └── slow-verify.mjs       慢放 T1–T4 验收（40 项，CDP 4× CPU 降速）+ slow-report.json
├── Dockerfile / docker-compose.yml / nginx.conf / .dockerignore
└── README.md
```

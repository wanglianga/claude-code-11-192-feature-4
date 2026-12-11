// 终点证据慢放验收脚本（feature-4）。
//
// 条件：空缓存 Chromium，CDP 施加 4 倍 CPU 降速（Emulation.setCPUThrottlingRate=4），
// 慢放节拍要求 6 个比赛时点/秒（STEP≈166.7ms）。默认用不带网络节流的纯静态服务托管 dist
// （题目规定的降速条件只有 CPU）；SLOW_THROTTLE=1 时改用 ./serve.mjs 的 4Mbps+100ms RTT 服务。
//
// 三个场景（每场景独立上下文）：
//  T1 连续顺放 16 点（6..21）：点击→首幅正确画面 ≤500ms；同一运行相邻正确更新 ≤260ms；
//     帧序完整；侧面 9/10 必须是空缺事件而非邻帧；解码备用池峰值 ≤6（含当前画面）。
//  T2 刚起播就倒回去：分别测“立即双点”和“走过 1 点后倒放”；
//     旧世代排队画面零残留，倒放从最后真正画出的帧连续递减。
//  T3 在缺帧 9/10 旁反复暂停/换向/逐帧：空缺位置与标记完整，最后命令生效，静置后无迟到绘制。
//
// 证据来源双轨：
//  - 页面内补丁记录 CanvasRenderingContext2D.drawImage/fillText 的真实落笔，并立即用
//    底边七格条解码器回读帧号（独立于应用自己的钩子）；
//  - window.motionState() / window.__slowMo.getSnapshot() 的 tick/draw/pool 遥测。
import { chromium } from 'playwright';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { startServer } from './serve.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DIST = path.join(ROOT, 'dist');
const PORT = Number(process.env.SLOW_PORT ?? 8902);
const THROTTLED = process.env.SLOW_THROTTLE === '1';
const BASE = `http://127.0.0.1:${PORT}`;
const CPU_RATE = 4;
const FIRST_FRAME_LIMIT_MS = 500;
const GAP_LIMIT_MS = 260;
const POOL_LIMIT = 6;
const POINTS = [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21];
const SIDE_MISSING = [9, 10];

const results = [];
const metrics = {};
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  —— ${detail}` : ''}`);
}

// 与 e2e/verify.mjs 相同的七格条/色标解码器，并补丁记录慢放画布的每一次真实落笔。
const INIT_SRC = `
window.__decodeCanvas = (canvas) => {
  const ctx = canvas.getContext('2d');
  let frame = 0;
  for (let k = 0; k < 7; k++) {
    const d = ctx.getImageData(13 + 16 * k - 2, 168, 5, 5).data;
    let s = 0;
    for (let i = 0; i < d.length; i += 4) s += (d[i] + d[i + 1] + d[i + 2]) / 3;
    if (s / (d.length / 4) > 128) frame += 1 << k;
  }
  const l = ctx.getImageData(6, 4, 8, 8).data;
  let r = 0, b = 0;
  for (let i = 0; i < l.length; i += 4) { r += l[i]; b += l[i + 2]; }
  r /= l.length / 4; b /= l.length / 4;
  return { frame, color: r > b + 40 ? 'red' : (b > r + 40 ? 'blue' : 'unknown') };
};
window.__slowPanel = (camera) =>
  window.__decodeCanvas(document.querySelector('#slowmo figure[data-camera="' + camera + '"] canvas'));
window.__drawLog = [];
window.__residentMax = 0;
(function () {
  const isSlowCanvas = (cv) => cv && cv.id && cv.id.indexOf('slow-canvas-') === 0;
  const origDraw = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (...args) {
    const ret = origDraw.apply(this, args);
    try {
      if (isSlowCanvas(this.canvas)) {
        const d = window.__decodeCanvas(this.canvas);
        window.__drawLog.push({
          kind: 'image',
          camera: this.canvas.id.replace('slow-canvas-', ''),
          frame: d.frame,
          color: d.color,
          at: performance.now(),
        });
      }
    } catch (_) { /* 解码采样失败不影响绘制 */ }
    return ret;
  };
  const origFillText = CanvasRenderingContext2D.prototype.fillText;
  CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) {
    const ret = origFillText.call(this, text, ...rest);
    try {
      if (isSlowCanvas(this.canvas) && String(text).indexOf('缺') !== -1) {
        window.__drawLog.push({
          kind: 'missing',
          camera: this.canvas.id.replace('slow-canvas-', ''),
          text: String(text),
          at: performance.now(),
        });
      }
    } catch (_) {}
    return ret;
  };
  const sample = () => {
    try {
      const r = window.__slowMo ? window.__slowMo.getSnapshot().pool.resident : 0;
      if (r > window.__residentMax) window.__residentMax = r;
    } catch (_) {}
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
})();
`;

function plainStaticServer(rootDir, port) {
  const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webm': 'video/webm',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    let filePath = path.join(rootDir, decodeURIComponent(url.pathname));
    if (url.pathname === '/' || url.pathname.endsWith('/')) filePath = path.join(filePath, 'index.html');
    fs.readFile(filePath, (err, data) => {
      if (err || !fs.statSync(filePath).isFile()) {
        res.writeHead(404).end('not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(data);
    });
  });
  return new Promise(resolve => {
    server.listen(port, '127.0.0.1', () => resolve({
      port,
      close: () => new Promise(done => server.close(done)),
    }));
  });
}

async function newThrottledPage(browser, path = '/') {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addInitScript(INIT_SRC);
  const page = await context.newPage();
  page.on('pageerror', err => console.log('  [pageerror]', String(err).slice(0, 400)));
  page.on('console', msg => {
    if (msg.type() === 'error') console.log('  [console.error]', msg.text().slice(0, 240));
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE });
  await page.goto(BASE + path, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => {
    const btn = document.querySelector('#start');
    return btn && !btn.disabled && window.__slowMo && window.motionState;
  }, null, { timeout: 20000 });
  // 等初始首点（帧 6）真实画出。
  await page.waitForFunction(() => (window.motionState().ticks?.length ?? 0) >= 1, null, { timeout: 10000 });
  return { context, page };
}

const stateOf = page => page.evaluate(() => window.motionState());
const drawLogOf = page => page.evaluate(() => window.__drawLog.slice());

async function clickCmd(page, selector) {
  return page.evaluate(sel => {
    window.__cmdAt = performance.now();
    const el = document.querySelector(sel);
    if (!el) throw new Error(`缺少控件 ${sel}`);
    el.click();
    return { at: window.__cmdAt, generation: window.motionState().generation };
  }, selector);
}

function gaps(values) {
  const out = [];
  for (let i = 1; i < values.length; i++) out.push(values[i] - values[i - 1]);
  return out;
}
const stats = arr => arr.length ? { min: Math.min(...arr), max: Math.max(...arr), avg: arr.reduce((a, b) => a + b, 0) / arr.length } : null;

async function main() {
  console.log('构建应用…');
  execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });

  const server = THROTTLED
    ? await startServer(DIST, PORT, path.join(HERE, 'slow-traffic.jsonl'))
    : await plainStaticServer(DIST, PORT);
  console.log(`静态服务：${BASE}（${THROTTLED ? '4Mbps+100ms 节流' : '不限网络'}，CPU 降速 ${CPU_RATE}x）`);

  const browser = await chromium.launch();
  const report = { cpuRate: CPU_RATE, networkThrottled: THROTTLED, scenarios: {} };

  try {
    // ================= T1：连续顺放 16 点 =================
    {
      const { context, page } = await newThrottledPage(browser);
      await page.evaluate(() => { window.__drawLog.length = 0; });
      const click = await clickCmd(page, '#start'); // 初始 idle → 完整 16 点顺放，世代 1
      const runGen = click.generation;

      await page.waitForFunction(
        g => {
          const st = window.motionState();
          return st.ticks.filter(t => t.generation === g).length >= 16 && st.mode === 'ended';
        },
        runGen,
        { timeout: 20000 },
      );
      // 留一点余量确认没有迟到 tick。
      await page.waitForTimeout(300);
      const st = await stateOf(page);
      const runTicks = st.ticks.filter(t => t.generation === runGen);
      const log = await drawLogOf(page);

      const seq = runTicks.map(t => t.point);
      check('T1 顺放产出 16 个时点 tick', runTicks.length === 16, `实际 ${runTicks.length}`);
      check('T1 帧序完整为 6..21', JSON.stringify(seq) === JSON.stringify(POINTS), JSON.stringify(seq));

      // 引擎自回读：每笔双机位记录的帧号/空缺标记。
      const frontOk = runTicks.every(t => {
        const f = t.cameras.find(c => c.camera === 'front');
        return f && !f.missing && f.decoded === t.point;
      });
      const sideChecks = runTicks.map(t => {
        const s = t.cameras.find(c => c.camera === 'side');
        const shouldMissing = SIDE_MISSING.includes(t.point);
        return s && s.missing === shouldMissing && (shouldMissing ? s.decoded === null : s.decoded === t.point);
      });
      check('T1 正面 16 帧绘制后回读帧号全部正确', frontOk);
      check('T1 侧面 14 帧正确、9/10 两点为空缺且回读为 null', sideChecks.every(Boolean),
        runTicks.map(t => `${t.point}:${t.cameras.find(c => c.camera === 'side')?.missing ? '缺' : t.cameras.find(c => c.camera === 'side')?.decoded}`).join(' '));

      // 独立像素落笔日志：按机位重建事件序列。
      const afterClick = log.filter(e => e.at >= click.at - 1);
      const frontEvents = afterClick.filter(e => e.camera === 'front' && e.kind === 'image');
      const sideEvents = afterClick.filter(e => e.camera === 'side');
      const frontSeq = frontEvents.map(e => e.frame);
      check('T1 独立像素日志：正面实际画出帧号序列 6..21', JSON.stringify(frontSeq) === JSON.stringify(POINTS), JSON.stringify(frontSeq));
      const sideSeq = sideEvents.map(e => (e.kind === 'missing' ? `M${e.at}` : e.frame));
      const sideExpect = [];
      for (const p of POINTS) sideExpect.push(SIDE_MISSING.includes(p) ? 'M' : p);
      const sideSeqNorm = sideEvents.map(e => (e.kind === 'missing' ? 'M' : e.frame));
      check('T1 独立像素日志：侧面序列含且仅含 9/10 空缺位置', JSON.stringify(sideSeqNorm) === JSON.stringify(sideExpect), JSON.stringify(sideSeqNorm));
      check('T1 侧面空缺事件文本为缺帧提示', sideEvents.some(e => e.kind === 'missing' && e.text.includes('缺')));

      // 首帧时延（页面时钟，从点击标记到第一笔正面落笔）。
      const firstFront = frontEvents[0];
      const firstLatency = firstFront ? firstFront.at - click.at : Infinity;
      metrics.t1FirstFrameMs = Math.round(firstLatency);
      check(`T1 点击后 ${FIRST_FRAME_LIMIT_MS}ms 内出现第一幅正确画面`, firstLatency <= FIRST_FRAME_LIMIT_MS, `${firstLatency.toFixed(1)} ms`);
      check('T1 首幅画面帧号为 6（红标）', firstFront && firstFront.frame === 6 && firstFront.color === 'red',
        JSON.stringify(firstFront && { frame: firstFront.frame, color: firstFront.color }));
      const firstSide = sideEvents[0];
      check('T1 首幅侧面画面帧号为 6（蓝标）', firstSide && firstSide.kind === 'image' && firstSide.frame === 6 && firstSide.color === 'blue',
        JSON.stringify(firstSide && { kind: firstSide.kind, frame: firstSide.frame, color: firstSide.color }));

      // 相邻正确更新间隔：以 tick 的实际绘制时间为准（同一运行世代）。
      const tickGaps = gaps(runTicks.map(t => t.at)).map(x => Math.round(x * 10) / 10);
      const gs = stats(tickGaps);
      metrics.t1Gap = gs;
      const maxGap = Math.max(...tickGaps);
      check(`T1 16 帧中任意相邻更新间隔 ≤ ${GAP_LIMIT_MS}ms`, maxGap <= GAP_LIMIT_MS,
        `max=${maxGap.toFixed(1)}ms min=${gs.min.toFixed(1)} avg=${gs.avg.toFixed(1)}`);
      // 独立像素日志的正面相邻落笔间隔同样受限。
      const drawGaps = gaps(frontEvents.map(e => e.at));
      const maxDrawGap = drawGaps.length ? Math.max(...drawGaps) : Infinity;
      check(`T1 像素落笔日志相邻间隔 ≤ ${GAP_LIMIT_MS}ms（独立轨道）`, maxDrawGap <= GAP_LIMIT_MS, `max=${maxDrawGap.toFixed(1)}ms`);

      // 顺序/空缺完整性：总时长应接近 15*STEP。
      const span = runTicks[runTicks.length - 1].at - runTicks[0].at;
      metrics.t1SpanMs = Math.round(span);
      console.log(`INFO  T1 顺放跨度 ${span.toFixed(0)} ms（标称 ${(15 * 1000 / 6).toFixed(0)} ms），间隔分布 ${JSON.stringify(gs)}`);

      // 备用池峰值（钩子内部峰值 + 页面 rAF 采样峰值）。
      const peak = st.pool.peak;
      const sampledMax = await page.evaluate(() => window.__residentMax);
      metrics.t1Pool = { peak, sampledMax, residentEnd: st.pool.resident, keysEnd: st.pool.keys };
      check(`T1 已解码备用画面峰值 ≤ ${POOL_LIMIT}（含当前显示）`, peak <= POOL_LIMIT && sampledMax <= POOL_LIMIT,
        `hook peak=${peak} rAF 采样峰值=${sampledMax} 结束 resident=${st.pool.resident}`);
      check('T1 结束时当前帧 21/21 仍在池内并计入占用', st.pool.keys.includes('front:21') && st.pool.keys.includes('side:21'), JSON.stringify(st.pool.keys));

      await context.close();
      report.scenarios.T1 = { seq, sideSeqNorm, firstLatencyMs: Math.round(firstLatency), gaps: tickGaps, gapStats: gs, spanMs: Math.round(span), pool: metrics.t1Pool };
    }

    // ================= T2a：起播与倒放同一事件循环内连续点击（极端竞态） =================
    {
      const { context, page } = await newThrottledPage(browser);
      await page.evaluate(() => { window.__drawLog.length = 0; });
      const race = await page.evaluate(() => {
        window.__cmdAt = performance.now();
        document.querySelector('#start').click();
        document.querySelector('#reverse').click();
        return { at: window.__cmdAt, g1: window.motionState().generation };
      });
      await page.waitForTimeout(1800); // 远超过旧队列任何可能的延时
      const st = await stateOf(page);
      const log = await drawLogOf(page);
      const stray = log.filter(e => e.at >= race.at);
      // 初始首帧在挂载时已画（日志已清空）；双点后 start 的首笔应被世代拦截、reverse 在边界无推进。
      check('T2a 起播即倒（同步双点）后无任何旧命令/新排队画面画出', stray.length === 0,
        `双点后落笔事件 ${stray.length}：${JSON.stringify(stray.slice(0, 6))}`);
      check('T2a 最终停在首点 6，双机位像素正确', (await page.evaluate(() => window.__slowPanel('front'))).frame === 6 &&
        (await page.evaluate(() => window.__slowPanel('side'))).frame === 6,
        JSON.stringify({ f: await page.evaluate(() => window.__slowPanel('front')), s: await page.evaluate(() => window.__slowPanel('side')) }));
      check('T2a 模式为暂停/停在首点', st.mode === 'paused' && st.point === 6, `mode=${st.mode} point=${st.point}`);
      check('T2a 池峰值 ≤ 6', st.pool.peak <= POOL_LIMIT, `peak=${st.pool.peak}`);
      metrics.t2aPoolPeak = st.pool.peak;
      await context.close();
      report.scenarios.T2a = { drawEventsAfterDoubleClick: stray.length, poolPeak: st.pool.peak };
    }

    // ================= T2b：走过 1 点后立刻倒放，必须从真实帧连续回退 =================
    {
      const { context, page } = await newThrottledPage(browser);
      await page.evaluate(() => { window.__drawLog.length = 0; });
      const start = await clickCmd(page, '#start');
      const runGen = start.generation;
      // 等顺放画出第 2 个 tick（首点 6 的起播笔 + 推进到 7）。
      await page.waitForFunction(
        g => window.motionState().ticks.filter(t => t.generation === g).length >= 2,
        runGen,
        { timeout: 8000 },
      );
      // 在倒放点击的同一次页面求值里读取“换向瞬间”的真实锚点与旧世代计数：
      // 等待轮询与点击之间的 CDP 往返可能让顺放多画出一帧，锚点必须以点击当下为准。
      const rev = await page.evaluate(runG => {
        window.__cmdAt = performance.now();
        document.querySelector('#reverse').click();
        const st = window.motionState();
        const gen1 = st.ticks.filter(t => t.generation === runG);
        return {
          at: window.__cmdAt,
          revGen: st.generation,
          anchorPoint: gen1.length ? gen1[gen1.length - 1].point : 6,
          gen1Count: gen1.length,
        };
      }, runGen);
      const revGen = rev.revGen;
      check('T2b 换向产生新世代且与顺放世代不同', revGen !== runGen,
        `run=${runGen} rev=${revGen} anchor=${rev.anchorPoint} gen1Count=${rev.gen1Count}`);

      // 倒放一路回退到首点 6 后停止（锚点至少为 7，因已等到第 2 个顺放 tick）。
      await page.waitForFunction(
        g => window.motionState().ticks.some(t => t.generation === g) && window.motionState().mode === 'paused',
        revGen,
        { timeout: 8000 },
      );
      await page.waitForTimeout(1200); // 等待旧顺放链的残留定时器（若取消失败会在此期间补画）
      const st = await stateOf(page);
      const runTicksAfter = st.ticks.filter(t => t.generation === runGen);
      const revTicks = st.ticks.filter(t => t.generation === revGen);
      const log = await drawLogOf(page);

      check('T2b 换向后旧顺放世代零新增 tick（旧队列不画）', runTicksAfter.length === rev.gen1Count,
        `换向瞬间 ${rev.gen1Count}，静置后 ${runTicksAfter.length}`);
      const revSeq = revTicks.map(t => t.point);
      const expectedRev = [];
      for (let p = rev.anchorPoint - 1; p >= 6; p--) expectedRev.push(p);
      check('T2b 倒放序列从点击瞬间的真实已显示帧连续递减到 6',
        JSON.stringify(revSeq) === JSON.stringify(expectedRev),
        `anchor=${rev.anchorPoint} revSeq=${JSON.stringify(revSeq)} expected=${JSON.stringify(expectedRev)}`);
      const firstRevLatency = revTicks[0] ? revTicks[0].at - rev.at : Infinity;
      metrics.t2bFirstReverseMs = Math.round(firstRevLatency);
      check(`T2b 倒放首笔在 ${FIRST_FRAME_LIMIT_MS}ms 内出现`, firstRevLatency <= FIRST_FRAME_LIMIT_MS, `${firstRevLatency.toFixed(1)} ms`);
      const revGaps = gaps(revTicks.map(t => t.at));
      const revMaxGap = revGaps.length ? Math.max(...revGaps) : 0;
      check(`T2b 倒放相邻更新间隔 ≤ ${GAP_LIMIT_MS}ms`, revMaxGap <= GAP_LIMIT_MS, `max=${revMaxGap.toFixed(1)}ms`);

      // 倒放期间独立像素日志不得出现高于切换锚点的顺放帧（旧命令残留）。
      const afterRev = log.filter(e => e.at >= rev.at && e.camera === 'front' && e.kind === 'image');
      const illegal = afterRev.filter(e => e.frame > rev.anchorPoint);
      check('T2b 倒放后像素日志无超过切换锚点的旧顺放帧', illegal.length === 0,
        `afterRev=${JSON.stringify(afterRev.map(e => e.frame))} anchor=${rev.anchorPoint}`);
      // 最终应回退到帧 6。
      const fp = await page.evaluate(() => window.__slowPanel('front'));
      const sp = await page.evaluate(() => window.__slowPanel('side'));
      check('T2b 最终双机位回到帧 6 且色标正确', fp.frame === 6 && fp.color === 'red' && sp.frame === 6 && sp.color === 'blue',
        `front=${JSON.stringify(fp)} side=${JSON.stringify(sp)} finalPoint=${st.point}`);
      check('T2b 池峰值 ≤ 6', st.pool.peak <= POOL_LIMIT, `peak=${st.pool.peak}`);
      metrics.t2bPoolPeak = st.pool.peak;
      await context.close();
      report.scenarios.T2b = { anchorPoint: rev.anchorPoint, revSeq, firstReverseMs: Math.round(firstRevLatency), revMaxGapMs: Math.round(revMaxGap * 10) / 10, poolPeak: st.pool.peak };
    }

    // ================= T3：缺帧旁反复暂停/换向/逐帧 =================
    {
      const { context, page } = await newThrottledPage(browser);
      await page.evaluate(() => { window.__drawLog.length = 0; });

      // 按“本次命令世代 + 帧号”精确等待该命令自己的 tick，避免在压力序列遗留的
      // 同帧旧 tick 上提前返回。
      const waitGenTick = (gen, point, sideMissing = false, timeout = 15000) =>
        page.waitForFunction(
          ({ gen: g, point: p, sideMissing: m }) => {
            const t = window.motionState().ticks.find(x => x.generation === g && x.point === p);
            if (!t) return false;
            const s = t.cameras.find(c => c.camera === 'side');
            return m ? s?.missing === true : s?.missing === false;
          },
          { gen, point, sideMissing },
          { timeout },
        );

      // 先到 8，再逐帧穿过 9、10 两个缺帧。
      const seek8 = await clickCmd(page, '#slow-point-8');
      await waitGenTick(seek8.generation, 8);
      const step9 = await clickCmd(page, '#step');
      await waitGenTick(step9.generation, 9, true);
      const step10 = await clickCmd(page, '#step');
      await waitGenTick(step10.generation, 10, true);

      const stepLat9 = (await stateOf(page)).ticks.filter(t => t.generation === step9.generation).at(-1);
      const stepLat10 = (await stateOf(page)).ticks.filter(t => t.generation === step10.generation).at(-1);
      metrics.t3StepLatency = {
        to9: stepLat9 ? Math.round(stepLat9.at - step9.at) : null,
        to10: stepLat10 ? Math.round(stepLat10.at - step10.at) : null,
      };
      check('T3 逐帧到缺帧 9/10 的绘制时延 ≤500ms',
        (metrics.t3StepLatency.to9 ?? Infinity) <= 500 && (metrics.t3StepLatency.to10 ?? Infinity) <= 500,
        JSON.stringify(metrics.t3StepLatency));

      // 缺帧旁反复暂停/换向/跳点（固定压力序列，节拍 167ms 远大于操作间隔，大量旧运行应被取消）。
      const chaos = ['#pause', '#reverse', '#pause', '#step', '#reverse', '#slow-point-9', '#pause',
        '#step-back', '#reverse', '#slow-point-10', '#pause', '#step', '#reverse', '#slow-point-8', '#pause'];
      for (const sel of chaos) {
        await clickCmd(page, sel);
        await page.waitForTimeout(35 + Math.floor(Math.random() * 45));
      }
      // 收尾：暂停后直达 11（两路都有画面），并等待“这一次 seek”自己的世代 tick。
      await clickCmd(page, '#pause');
      const seek11 = await clickCmd(page, '#slow-point-11');
      await waitGenTick(seek11.generation, 11);
      await page.waitForFunction(() => {
        const f = document.querySelector('#slowmo figure[data-camera="front"]');
        const s = document.querySelector('#slowmo figure[data-camera="side"]');
        return f.dataset.state === 'ok' && s.dataset.state === 'ok';
      }, null, { timeout: 8000 });

      const ticksAtSettle = (await stateOf(page)).ticks.length;
      await page.waitForTimeout(1200); // 任何未取消的旧定时器都会在这期间补画
      const st = await stateOf(page);
      check('T3 收尾静置 1.2s 后无迟到/排队画面', st.ticks.length === ticksAtSettle, `settle 时 ${ticksAtSettle} ticks，之后 ${st.ticks.length}`);

      const fp = await page.evaluate(() => window.__slowPanel('front'));
      const sp = await page.evaluate(() => window.__slowPanel('side'));
      check('T3 最后命令（直达 11）双机位均为帧 11 且色标正确',
        fp.frame === 11 && fp.color === 'red' && sp.frame === 11 && sp.color === 'blue',
        `front=${JSON.stringify(fp)} side=${JSON.stringify(sp)} label=${await page.textContent('#label')}`);
      check('T3 最后一笔属于 seek 11 世代', st.ticks.at(-1).point === 11 && st.ticks.at(-1).generation === seek11.generation,
        `last=${st.ticks.at(-1).point} gen=${st.ticks.at(-1).generation} seekGen=${seek11.generation}`);

      // 全场景 tick 的空缺标记必须与清单严格一致，且 9/10 都实际出现过空缺。
      let gapViolation = [];
      let sawMissing9 = false;
      let sawMissing10 = false;
      for (const t of st.ticks) {
        const s = t.cameras.find(c => c.camera === 'side');
        if (!s) continue;
        const expectMissing = SIDE_MISSING.includes(t.point);
        if (s.missing !== expectMissing || (expectMissing ? s.decoded !== null : s.decoded !== t.point)) {
          gapViolation.push({ point: t.point, missing: s.missing, decoded: s.decoded });
        }
        if (t.point === 9 && s.missing) sawMissing9 = true;
        if (t.point === 10 && s.missing) sawMissing10 = true;
      }
      check('T3 所有 tick 的侧面空缺/帧号与清单严格一致（无邻帧冒充）', gapViolation.length === 0, JSON.stringify(gapViolation.slice(0, 5)));
      check('T3 缺帧 9 与 10 都在所属时刻显示过空缺', sawMissing9 && sawMissing10, `9=${sawMissing9} 10=${sawMissing10}`);

      // 独立像素日志：压力序列会多次回到缺帧时点，补丁记录的空缺落笔次数必须与
      // 钩子中侧面缺帧 tick 的笔数一一对应（每次空缺渲染只产生一条“缺 帧”fillText 事件）。
      const log = await drawLogOf(page);
      const sideLog = log.filter(e => e.camera === 'side');
      const missingEvents = sideLog.filter(e => e.kind === 'missing');
      const missingTickCount = st.displayedSide.filter(d => d.missing).length;
      check('T3 像素补丁空缺落笔数与钩子缺帧笔数一致（无邻帧冒充、无漏画）',
        missingEvents.length === missingTickCount && missingEvents.length >= 2,
        `补丁空缺事件 ${missingEvents.length}，钩子侧面缺帧记录 ${missingTickCount}`);
      const imgFrames = sideLog.filter(e => e.kind === 'image').map(e => e.frame);
      const has8before = imgFrames.indexOf(8) !== -1;
      const has11after = imgFrames.lastIndexOf(11) !== -1;
      check('T3 缺帧两侧邻帧 8 与 11 均真实画出', has8before && has11after, `side image frames 含 ${imgFrames.filter(f => [8,11].includes(f)).join(',')}`);

      const residentMaxSampled = await page.evaluate(() => window.__residentMax);
      check('T3 池峰值 ≤ 6', st.pool.peak <= POOL_LIMIT && residentMaxSampled <= POOL_LIMIT,
        `peak=${st.pool.peak} rAF 采样峰值=${residentMaxSampled}`);
      metrics.t3PoolPeak = st.pool.peak;
      metrics.t3Ticks = st.ticks.length;
      metrics.t3MissingPaints = missingEvents.length;
      await context.close();
      report.scenarios.T3 = {
        stepLatency: metrics.t3StepLatency,
        ticks: st.ticks.length,
        missingEvents: missingEvents.length,
        missingTickCount,
        poolPeak: st.pool.peak,
        residentMaxSampled,
      };
    }

    // ================= T4：独立静态入口 /motion/（与随题样例同契约的正确实现） =================
    {
      const { context, page } = await newThrottledPage(browser, '/motion/');
      await page.waitForFunction(() => typeof window.motionState === 'function' && window.motionState().ticks.length >= 1, null, { timeout: 15000 });
      const click = await clickCmd(page, '#start');
      const runGen = click.generation;
      await page.waitForFunction(
        g => { const st = window.motionState(); return st.ticks.filter(t => t.generation === g).length >= 16 && st.mode === 'ended'; },
        runGen,
        { timeout: 20000 },
      );
      const st = await stateOf(page);
      const run = st.ticks.filter(t => t.generation === runGen);
      const seq = run.map(t => t.point);
      check('T4 /motion 独立页 16 点帧序完整为 6..21', JSON.stringify(seq) === JSON.stringify(POINTS), JSON.stringify(seq));
      const sidePattern = run.map(t => {
        const s = t.cameras.find(c => c.camera === 'side');
        return SIDE_MISSING.includes(t.point) ? (s.missing ? 'M' : 'X') : (s.missing || s.decoded !== t.point ? 'X' : t.point);
      });
      check('T4 /motion 侧面 9/10 空缺且其余帧回读正确', JSON.stringify(sidePattern) === JSON.stringify(POINTS.map(p => (SIDE_MISSING.includes(p) ? 'M' : p))), JSON.stringify(sidePattern));
      const t4Gaps = gaps(run.map(t => t.at));
      const t4MaxGap = Math.max(...t4Gaps);
      const firstLat = run[0].at - click.at;
      check(`T4 /motion 首帧 ≤${FIRST_FRAME_LIMIT_MS}ms、相邻间隔 ≤${GAP_LIMIT_MS}ms`, firstLat <= FIRST_FRAME_LIMIT_MS && t4MaxGap <= GAP_LIMIT_MS,
        `first=${firstLat.toFixed(1)}ms maxGap=${t4MaxGap.toFixed(1)}ms`);
      const gapBtns = await page.evaluate(() => document.querySelectorAll('#timeline button.gap').length);
      check('T4 /motion 时点条标记 2 个侧面缺帧', gapBtns === 2, `gap buttons=${gapBtns}`);
      check('T4 /motion 解码池峰值与结束驻留均 ≤ 6', st.pool.peak <= POOL_LIMIT && st.resident <= POOL_LIMIT,
        `peak=${st.pool.peak} resident=${st.resident}`);
      metrics.t4 = { firstLatencyMs: Math.round(firstLat), maxGapMs: Math.round(t4MaxGap * 10) / 10, poolPeak: st.pool.peak, residentEnd: st.resident };
      await context.close();
      report.scenarios.T4 = metrics.t4;
    }

    report.metrics = metrics;
    fs.writeFileSync(path.join(HERE, 'slow-report.json'), JSON.stringify(report, null, 2) + '\n');
    console.log('\n慢放验收指标：');
    console.log(JSON.stringify(metrics, null, 2));
  } finally {
    await browser.close();
    await server.close();
  }

  const failed = results.filter(r => !r.ok);
  console.log(`\n慢放验收 ${results.length - failed.length}/${results.length} 项通过（CPU ${CPU_RATE}x 降速${THROTTLED ? '，网络节流' : ''}）`);
  if (failed.length) {
    for (const f of failed) console.log(`  FAIL: ${f.name} — ${f.detail}`);
    process.exit(1);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

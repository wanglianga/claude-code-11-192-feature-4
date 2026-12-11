// 终点证据慢放引擎（框架无关）。
//
// 验收口径（本题）：
//  - 16 个比赛时点固定为比赛帧 6..21，顺放节奏 6 时点/秒（STEP_MS = 1000/6）；
//  - 正面 16 帧齐全；侧面在时点 9、10 缺素材，必须在“所属时刻”画空缺，
//    绝不把相邻帧解码后冒充该时点；
//  - 顺放/倒放/暂停/逐帧/跳点全部以“上一次真正画到画布上的时点”为锚点继续；
//  - 任何新命令都通过世代号（epoch）作废旧调度：clearTimeout + 取帧后落笔前
//    双重校验，暂停或换向后旧命令排队的画面一帧都不会再画出；
//  - 已解码备用画面池硬上限 6 张完整 320×180 画面，当前显示的两张（双机位）也计入；
//  - 节拍采用固定截止时间调度：每个推进点的目标时刻为“锚点时刻 + n*STEP”，
//    本笔绘制/回读耗时只会压缩下一次等待，不会叠加进相邻更新间隔；
//  - 每次实际绘制后立即用底边七格条回读帧号、采色，记录真实画出的帧与时间戳，
//    供验收脚本/钩子核对帧序、间隔与峰值占用。

export type SlowCamera = 'front' | 'side';

export const SLOW_CAMERAS: SlowCamera[] = ['front', 'side'];

/** 随题 16 个比赛时点（比赛帧号，从 0 起计、24 帧/秒编码在画面里）。 */
export const SLOW_POINTS: readonly number[] = Array.from({ length: 16 }, (_, i) => 6 + i);

/** 慢放节奏：每秒 6 个比赛时点（四倍 CPU 降速环境下的验收节拍）。 */
export const STEP_MS = 1000 / 6;

/** 最多同时保留的已解码完整画面数（当前显示画面计入）。 */
export const MAX_DECODED_FRAMES = 6;

export const FRAME_W = 320;
export const FRAME_H = 180;

export type SlowMode = 'idle' | 'forward' | 'reverse' | 'paused' | 'ended';

export type PaintReason = 'init' | 'start' | 'forward' | 'reverse' | 'step-fwd' | 'step-back' | 'seek';

export interface SlowFileMeta {
  path: string;
  bytes: number;
  sha256: string;
}

export interface SlowManifest {
  id: string;
  title: string;
  fps: number;
  cadencePerSecond: number;
  stepMs: number;
  canvas: { width: number; height: number };
  points: number[];
  cameras: Record<SlowCamera, {
    label: string;
    dir: string;
    available: number[];
    missing: number[];
    files: Record<string, SlowFileMeta>;
  }>;
  note?: string;
}

export interface CameraPaintRecord {
  camera: SlowCamera;
  index: number;
  point: number;
  missing: boolean;
  /** 绘制后从画布底边七格条回读出的帧号；空缺画面为 null。 */
  decoded: number | null;
  /** (10,12) 单点 RGBA，沿用随题 motion 样例的取证采样位置。 */
  color: [number, number, number, number] | null;
  /** 该机位这一笔真正 drawImage/画空缺前的 performance.now()。 */
  at: number;
  source: string | null;
}

export interface TickRecord {
  seq: number;
  generation: number;
  reason: PaintReason;
  mode: SlowMode;
  index: number;
  point: number;
  at: number;
  /** 与上一个时点 tick 的绘制间隔（同一运行内用 generation 过滤后核算）。 */
  gapMs: number | null;
  cameras: CameraPaintRecord[];
}

export interface PoolSnapshot {
  resident: number;
  peak: number;
  max: number;
  decodes: number;
  keys: string[];
}

export interface SlowSnapshot {
  ready: boolean;
  mode: SlowMode;
  index: number;
  point: number;
  generation: number;
  pool: PoolSnapshot;
  /** 每次 emit 都是新数组，便于 React 记忆化与外部按快照读取。 */
  ticks: TickRecord[];
  draws: CameraPaintRecord[];
  manifest: SlowManifest | null;
}

export interface MotionState {
  /** 兼容随题 /motion 样例 window.motionState() 的单路记录（默认正面）。 */
  displayed: Array<{
    frame: number;
    pixels: number | null;
    at: number;
    color: [number, number, number, number] | null;
    missing: boolean;
    camera: SlowCamera;
    index: number;
  }>;
  displayedFront: MotionState['displayed'];
  displayedSide: MotionState['displayed'];
  peak: number;
  decodes: number;
  resident: number;
  max: number;
  mode: SlowMode;
  index: number;
  point: number;
  generation: number;
  ticks: TickRecord[];
  pool: PoolSnapshot;
}

interface Cadence {
  /** 锚点帧（已显示）对应的页面时钟时刻。 */
  anchorAt: number;
  /** 锚点下标。 */
  anchorIndex: number;
  dir: 1 | -1;
  /** 已经完成的推进次数（下一次推进是第 done+1 拍）。 */
  done: number;
}

let manifestPromise: Promise<SlowManifest> | null = null;

// 清单由页面根下的 ./slowmo/manifest.json 加载；清单内文件路径（./front/6.png）
// 必须相对“清单所在目录” /slowmo/ 解析，而不是相对文档根。
const MANIFEST_URL = new URL('./slowmo/manifest.json', document.baseURI).href;

export function loadSlowManifest(): Promise<SlowManifest> {
  if (!manifestPromise) {
    manifestPromise = fetch(MANIFEST_URL)
      .then(res => {
        if (!res.ok) throw new Error(`慢放清单加载失败：HTTP ${res.status}`);
        return res.json() as Promise<SlowManifest>;
      })
      .catch(err => {
        manifestPromise = null;
        throw err;
      });
  }
  return manifestPromise;
}

function assetUrl(meta: SlowFileMeta): string {
  return new URL(meta.path, MANIFEST_URL).href;
}

// ---- 画布像素回读：底边七格明暗条 → 帧号；(10,12) 单点色标 ----

export function decodeStripFrame(ctx: CanvasRenderingContext2D): number {
  let frame = 0;
  for (let k = 0; k < 7; k++) {
    const data = ctx.getImageData(13 + 16 * k - 2, 168, 5, 5).data;
    let sum = 0;
    const n = data.length / 4;
    for (let i = 0; i < data.length; i += 4) sum += (data[i] + data[i + 1] + data[i + 2]) / 3;
    if (sum / n > 128) frame += 1 << k;
  }
  return frame;
}

function sampleBadgeColor(ctx: CanvasRenderingContext2D): [number, number, number, number] {
  const d = ctx.getImageData(10, 12, 1, 1).data;
  return [d[0], d[1], d[2], d[3]];
}

/** 绘制“缺帧空缺”：明确的空缺画面，不使用任何邻帧像素，底边条区保持全暗。 */
function paintVacancy(ctx: CanvasRenderingContext2D, point: number, camera: SlowCamera): void {
  ctx.clearRect(0, 0, FRAME_W, FRAME_H);
  ctx.fillStyle = '#101828';
  ctx.fillRect(0, 0, FRAME_W, FRAME_H);
  // 斜纹底，强化“无画面”而非黑屏录像。
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.18)';
  ctx.lineWidth = 2;
  for (let x = -FRAME_H; x < FRAME_W + FRAME_H; x += 18) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x + FRAME_H, FRAME_H);
    ctx.stroke();
  }
  ctx.textAlign = 'center';
  ctx.fillStyle = '#f87171';
  ctx.font = 'bold 30px system-ui, sans-serif';
  ctx.fillText('缺 帧', FRAME_W / 2, 78);
  ctx.fillStyle = '#e2e8f0';
  ctx.font = 'bold 18px system-ui, sans-serif';
  ctx.fillText(`比赛时点 ${point} 无${camera === 'side' ? '侧面' : '正面'}画面`, FRAME_W / 2, 112);
  ctx.fillStyle = '#94a3b8';
  ctx.font = '13px system-ui, sans-serif';
  ctx.fillText('MISSING FRAME · 不得以相邻帧顶替', FRAME_W / 2, 138);
  ctx.textAlign = 'left';
}

// ---- 有界已解码画面池（硬上限 6 张，LRU 淘汰非固定项；当前显示帧固定） ----

interface PoolEntry {
  img: HTMLImageElement;
  key: string;
}

/**
 * 稳健解码：onload 即可绘制（再尽力 await decode 确保解码完成）；
 * 单次加载/解码超过 timeoutMs 视为挂起并 reject，由池层重试，避免快速切换时
 * 个别图片解码 Promise 永不落定而把某个时点永久卡住。
 */
function loadDecodedImage(url: string, timeoutMs = 5000): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`图片解码超时：${url}`));
    }, timeoutMs);
    img.onload = () => {
      if (settled) return;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(img);
      };
      // decode() 在个别 Chromium 快速 churn 场景可能延迟；onload 已足以绘制，
      // 因此 decode 成功/失败都放行，超时定时器仍兜底。
      if (typeof img.decode === 'function') {
        img.decode().then(done, done);
      } else {
        done();
      }
    };
    img.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`图片加载失败：${url}`));
    };
    img.src = url;
  });
}

class DecodedFramePool {
  private entries = new Map<string, PoolEntry>();
  private inflight = new Map<string, Promise<HTMLImageElement>>();
  private pinned = new Set<string>();
  peak = 0;
  decodes = 0;
  readonly max = MAX_DECODED_FRAMES;

  pin(keys: string[]): void {
    this.pinned = new Set(keys);
  }

  snapshot(): PoolSnapshot {
    return {
      resident: this.entries.size,
      peak: this.peak,
      max: this.max,
      decodes: this.decodes,
      keys: [...this.entries.keys()],
    };
  }

  async acquire(key: string, url: string): Promise<HTMLImageElement> {
    const hit = this.entries.get(key);
    if (hit) return hit.img;
    const flying = this.inflight.get(key);
    if (flying) return flying;
    const task = (async () => {
      let lastError: unknown = null;
      // 最多 3 次：覆盖一次性的解码/网络挂起。
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const img = await loadDecodedImage(url);
          this.decodes += 1;
          this.entries.set(key, { img, key });
          this.inflight.delete(key);
          this.evict();
          this.peak = Math.max(this.peak, this.entries.size);
          return img;
        } catch (err) {
          lastError = err;
          await new Promise<void>(resolve => setTimeout(resolve, 60 * (attempt + 1)));
        }
      }
      this.inflight.delete(key);
      throw lastError instanceof Error ? lastError : new Error(`图片解码失败：${key}`);
    })();
    this.inflight.set(key, task);
    task.catch(() => this.inflight.delete(key));
    return task;
  }

  private evict(): void {
    // Map 按插入序遍历：淘汰最久未用且未被当前画面固定的条目，直到不超上限。
    while (this.entries.size > this.max) {
      let victim: string | null = null;
      for (const key of this.entries.keys()) {
        if (!this.pinned.has(key)) {
          victim = key;
          break;
        }
      }
      if (!victim) break; // 全部被固定（实际只会固定当前双机位 ≤2 张，不会发生）
      this.entries.delete(victim);
    }
  }

  destroy(): void {
    this.entries.clear();
    this.inflight.clear();
    this.pinned.clear();
  }
}

export interface ControllerOptions {
  canvases: Record<SlowCamera, HTMLCanvasElement>;
  onChange?: (snapshot: SlowSnapshot) => void;
}

export class SlowMoController {
  private canvases: Record<SlowCamera, HTMLCanvasElement>;
  private onChange?: (snapshot: SlowSnapshot) => void;
  private pool = new DecodedFramePool();

  private manifest: SlowManifest | null = null;
  private mode: SlowMode = 'idle';
  private index = 0; // 最后一次真正绘制的时点下标（0..15）
  private generation = 0; // 命令世代：每次新命令 +1，旧调度/旧落笔画全部失效
  private timer: ReturnType<typeof setTimeout> | null = null;
  private cadence: Cadence | null = null;
  private seq = 0;
  private ticks: TickRecord[] = [];
  private draws: CameraPaintRecord[] = [];
  private lastTickAt: number | null = null;
  private destroyed = false;

  constructor(options: ControllerOptions) {
    this.canvases = options.canvases;
    this.onChange = options.onChange;
  }

  // ---- 生命周期 ----

  async init(): Promise<void> {
    this.manifest = await loadSlowManifest();
    if (this.destroyed) return;
    this.emit();
    // 打开即停在第一个时点 6：画出真实首帧（同时完成首对帧预热）。
    await this.renderIndex(0, 'init', this.generation);
    this.emit();
  }

  destroy(): void {
    this.destroyed = true;
    this.bumpGeneration();
    this.pool.destroy();
  }

  // ---- 对外命令（全部以 this.index —— 实际已显示时点 —— 为锚） ----

  /**
   * 主“顺放”按钮：
   *  - 初始/结束态：从第 1 个时点（帧 6）开始一次完整 16 点顺放（点击即画首帧）；
   *  - 暂停态：从当前真实画面继续向前（按 6 点/秒节拍推进）；
   *  - 顺放运行中：忽略（暂停请用暂停按钮）。
   */
  playForward(): void {
    if (this.mode === 'forward') return;
    if (this.mode === 'idle' || this.mode === 'ended') {
      this.startFullRun();
      return;
    }
    this.beginCadence('forward', 1);
  }

  /** 显式“从头顺放 6→21”：无条件重置到首点并立即绘制，再按节拍走完 16 点。 */
  startFullRun(): void {
    this.bumpGeneration();
    const gen = this.generation;
    this.mode = 'forward';
    this.index = 0;
    this.lastTickAt = null;
    this.cadence = null;
    this.emit();
    void (async () => {
      const tick = await this.renderIndex(0, 'start', gen);
      if (!tick || gen !== this.generation || this.destroyed) return;
      this.index = 0;
      // 以首帧实际落笔时刻为节拍锚点：第 n 拍目标 = anchorAt + n*STEP。
      this.cadence = { anchorAt: tick.at, anchorIndex: 0, dir: 1, done: 0 };
      this.emit();
      this.prefetchWindow(0, 1);
      this.scheduleCadence(gen);
    })();
  }

  /** 倒放：从当前实际显示的时点向小帧号走；旧顺放调度立即作废。 */
  playReverse(): void {
    if (this.mode === 'reverse') return;
    this.beginCadence('reverse', -1);
  }

  /** 暂停：作废待触发定时器与在途绘制，画布保留最后一笔真实画面。 */
  pause(): void {
    this.bumpGeneration();
    this.mode = 'paused';
    this.cadence = null;
    this.emit();
  }

  /** 转为逐帧核对：停掉运行，从当前真实画面立即前进一个时点。 */
  stepForward(): void {
    this.step(1);
  }

  stepBackward(): void {
    this.step(-1);
  }

  private step(direction: 1 | -1): void {
    this.bumpGeneration();
    const gen = this.generation;
    this.cadence = null;
    const next = Math.min(SLOW_POINTS.length - 1, Math.max(0, this.index + direction));
    this.mode = 'paused';
    if (next === this.index) {
      this.emit();
      return;
    }
    void (async () => {
      const tick = await this.renderIndex(next, direction === 1 ? 'step-fwd' : 'step-back', gen);
      if (!tick || gen !== this.generation || this.destroyed) return;
      this.index = next;
      this.emit();
    })();
  }

  /** 时点条直达：跳到任意 16 点之一（缺帧时点画空缺）。 */
  seek(index: number): void {
    const i = Math.min(SLOW_POINTS.length - 1, Math.max(0, Math.trunc(index)));
    this.bumpGeneration();
    const gen = this.generation;
    this.cadence = null;
    this.mode = 'paused';
    if (i === this.index) {
      this.emit();
      return;
    }
    void (async () => {
      const tick = await this.renderIndex(i, 'seek', gen);
      if (!tick || gen !== this.generation || this.destroyed) return;
      this.index = i;
      this.emit();
    })();
  }

  // ---- 节拍调度（固定截止时间，旧世代一律失效） ----

  private beginCadence(mode: SlowMode, dir: 1 | -1): void {
    this.bumpGeneration();
    const gen = this.generation;
    this.mode = mode;
    // 锚点是当前已显示帧；以命令时刻为新节拍起点，一个 STEP 后走出第一拍。
    this.cadence = { anchorAt: performance.now(), anchorIndex: this.index, dir, done: 0 };
    this.emit();
    this.prefetchWindow(this.index, dir);
    this.scheduleCadence(gen);
  }

  private bumpGeneration(): void {
    this.generation += 1;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleCadence(gen: number): void {
    const cadence = this.cadence;
    if (!cadence || gen !== this.generation) return;
    const nextBeat = cadence.done + 1;
    const targetAt = cadence.anchorAt + nextBeat * STEP_MS;
    const delay = Math.max(0, targetAt - performance.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.advanceCadence(gen);
    }, delay);
  }

  private async advanceCadence(gen: number): Promise<void> {
    if (gen !== this.generation || this.destroyed) return;
    const cadence = this.cadence;
    if (!cadence) return;
    const next = this.index + cadence.dir;
    if (next < 0 || next >= SLOW_POINTS.length) {
      // 走到序列边界：顺放结束停在 21；倒放到头停在 6（保留画面）。
      this.cadence = null;
      this.mode = cadence.dir === 1 ? 'ended' : 'paused';
      this.emit();
      return;
    }
    const reason: PaintReason = cadence.dir === 1 ? 'forward' : 'reverse';
    const tick = await this.renderIndex(next, reason, gen);
    // 绘制期间若有新命令（暂停/换向/跳点），本笔已在 renderIndex 内被世代拦截，
    // 这里也绝不继续排队。
    if (!tick || gen !== this.generation || this.destroyed || this.cadence !== cadence) return;
    this.index = next;
    cadence.done += 1;
    this.emit();
    this.prefetchWindow(next, cadence.dir);
    this.scheduleCadence(gen);
  }

  private cameraKey(camera: SlowCamera, point: number): string {
    return `${camera}:${point}`;
  }

  private sourceFor(camera: SlowCamera, point: number): SlowFileMeta | null {
    return this.manifest?.cameras[camera].files[String(point)] ?? null;
  }

  /** 预取行进方向后 2 个时点的可用帧；池容量由 DecodedFramePool 硬约束。 */
  private prefetchWindow(index: number, direction: 1 | -1): void {
    if (!this.manifest) return;
    for (let ahead = 1; ahead <= 2; ahead++) {
      const j = index + direction * ahead;
      if (j < 0 || j >= SLOW_POINTS.length) continue;
      const point = SLOW_POINTS[j];
      for (const camera of SLOW_CAMERAS) {
        const meta = this.sourceFor(camera, point);
        if (!meta) continue; // 缺帧时点无图可预取
        const key = this.cameraKey(camera, point);
        void this.pool.acquire(key, assetUrl(meta)).catch(() => {
          /* 预取失败不影响主流程：正式绘制时会再试并记录 */
        });
      }
    }
  }

  /**
   * 把时点 i 的双机位画面真正画到各自 canvas，并写取证记录。
   * 世代不匹配时在“任何落笔之前”返回 null —— 旧命令的异步取帧不会画出旧画面。
   */
  private async renderIndex(i: number, reason: PaintReason, gen: number): Promise<TickRecord | null> {
    if (!this.manifest || this.destroyed) return null;
    const point = SLOW_POINTS[i];

    // 先固定本时点实际要显示的画面槽位，再取帧；淘汰时不会删掉当前画面。
    const targetKeys: string[] = [];
    for (const camera of SLOW_CAMERAS) {
      if (this.sourceFor(camera, point)) targetKeys.push(this.cameraKey(camera, point));
    }
    this.pool.pin(targetKeys);

    // 阶段一：把双机位所需画面都取齐（缺帧/失败记为 null）。此阶段不落任何一笔。
    const prepared: Array<{
      camera: SlowCamera;
      meta: SlowFileMeta | null;
      img: HTMLImageElement | null;
    }> = [];
    for (const camera of SLOW_CAMERAS) {
      const meta = this.sourceFor(camera, point);
      let img: HTMLImageElement | null = null;
      if (meta) {
        try {
          img = await this.pool.acquire(this.cameraKey(camera, point), assetUrl(meta));
        } catch {
          img = null;
        }
      }
      prepared.push({ camera, meta, img });
    }
    // 关键取消点：取帧期间用户暂停/换向/跳点，则本笔整体放弃，一帧都不画。
    if (gen !== this.generation || this.destroyed) return null;

    // 阶段二：世代仍有效，同步完成双机位落笔与回读，保证两路同属一个时点。
    const cameraRecords: CameraPaintRecord[] = [];
    for (const { camera, meta, img } of prepared) {
      const canvas = this.canvases[camera];
      // 每笔绘制后都要 getImageData 回读帧号，启用 willReadFrequently 走软件回读路径。
      const ctx = canvas?.getContext('2d', { willReadFrequently: true });
      if (!canvas || !ctx) continue;
      const missing = !meta || !img;
      const at = performance.now();
      ctx.clearRect(0, 0, FRAME_W, FRAME_H);
      if (missing) {
        paintVacancy(ctx, point, camera);
      } else {
        ctx.drawImage(img, 0, 0, FRAME_W, FRAME_H);
      }
      const decoded = missing ? null : decodeStripFrame(ctx);
      const color = missing ? null : sampleBadgeColor(ctx);
      const record: CameraPaintRecord = {
        camera,
        index: i,
        point,
        missing,
        decoded,
        color,
        at,
        source: meta ? meta.path : null,
      };
      cameraRecords.push(record);
      this.draws.push(record);
    }

    const now = cameraRecords[0]?.at ?? performance.now();
    const gapMs = this.lastTickAt === null ? null : now - this.lastTickAt;
    this.lastTickAt = now;
    const tick: TickRecord = {
      seq: ++this.seq,
      generation: gen,
      reason,
      mode: this.mode,
      index: i,
      point,
      at: now,
      gapMs,
      cameras: cameraRecords,
    };
    this.ticks.push(tick);
    return tick;
  }

  // ---- 快照 / 钩子 ----

  private emit(): void {
    this.onChange?.(this.getSnapshot());
  }

  getSnapshot(): SlowSnapshot {
    return {
      ready: this.manifest !== null,
      mode: this.mode,
      index: this.index,
      point: SLOW_POINTS[this.index],
      generation: this.generation,
      pool: this.pool.snapshot(),
      // 拷贝数组：React 依赖引用变化即可重算，外部读到的也是调用时刻的稳定切片。
      ticks: [...this.ticks],
      draws: [...this.draws],
      manifest: this.manifest,
    };
  }

  /** 兼容随题 /motion 样例的 window.motionState() 形态，并扩展双机位与节拍明细。 */
  motionState(): MotionState {
    const toFixture = (d: CameraPaintRecord): MotionState['displayed'][number] => ({
      frame: d.point,
      pixels: d.decoded,
      at: d.at,
      color: d.color,
      missing: d.missing,
      camera: d.camera,
      index: d.index,
    });
    return {
      displayed: this.draws.filter(d => d.camera === 'front').map(toFixture),
      displayedFront: this.draws.filter(d => d.camera === 'front').map(toFixture),
      displayedSide: this.draws.filter(d => d.camera === 'side').map(toFixture),
      peak: this.pool.peak,
      decodes: this.pool.decodes,
      resident: this.pool.snapshot().resident,
      max: MAX_DECODED_FRAMES,
      mode: this.mode,
      index: this.index,
      point: SLOW_POINTS[this.index],
      generation: this.generation,
      ticks: [...this.ticks],
      pool: this.pool.snapshot(),
    };
  }
}

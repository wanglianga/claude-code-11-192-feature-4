import { useEffect, useMemo, useRef, useState } from 'react';
import {
  MAX_DECODED_FRAMES,
  SLOW_CAMERAS,
  SLOW_POINTS,
  STEP_MS,
  SlowMoController,
  type CameraPaintRecord,
  type SlowSnapshot,
} from './engine';

const MODE_TEXT: Record<SlowSnapshot['mode'], string> = {
  idle: '待播放',
  forward: '顺放中',
  reverse: '倒放中',
  paused: '已暂停',
  ended: '顺放结束',
};

function lastRecordByCamera(draws: CameraPaintRecord[]): Record<string, CameraPaintRecord | undefined> {
  const out: Record<string, CameraPaintRecord | undefined> = {};
  for (const d of draws) out[d.camera] = d; // 顺序追加，后者覆盖
  return out;
}

export function SlowMotionReview() {
  const frontCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const sideCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const controllerRef = useRef<SlowMoController | null>(null);
  const [snap, setSnap] = useState<SlowSnapshot | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const controller = new SlowMoController({
      canvases: {
        front: frontCanvasRef.current as HTMLCanvasElement,
        side: sideCanvasRef.current as HTMLCanvasElement,
      },
      onChange: setSnap,
    });
    controllerRef.current = controller;

    // 验收钩子：既有 /motion 样例约定 window.motionState()，另挂完整控制器与别名。
    const w = window as unknown as Record<string, unknown>;
    w.__slowMo = controller;
    w.__slowMotion = controller;
    w.slowMoState = () => controller.getSnapshot();
    w.motionState = () => controller.motionState();

    let cancelled = false;
    controller.init().then(
      () => {
        if (!cancelled) setReady(true);
      },
      err => {
        console.error('慢放初始化失败', err);
      },
    );

    return () => {
      cancelled = true;
      controller.destroy();
      controllerRef.current = null;
      delete w.__slowMo;
      delete w.__slowMotion;
      delete w.slowMoState;
      delete w.motionState;
    };
  }, []);

  // 方向键逐帧：仅当焦点位于慢放席内时接管，避免与顶部核对点导航的 ←/→ 冲突。
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      if (!target || !target.closest?.('#slowmo')) return;
      const controller = controllerRef.current;
      if (!controller) return;
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        controller.stepForward();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        controller.stepBackward();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const latest = useMemo(() => lastRecordByCamera(snap?.draws ?? []), [snap?.draws]);
  const currentPoint = SLOW_POINTS[snap?.index ?? 0];
  const sideMissingHere = snap?.manifest?.cameras.side.missing.includes(currentPoint) ?? false;

  // 最近一次运行世代内的相邻更新最大间隔（仅展示用，验收脚本自行按世代核算）。
  const runGapStats = useMemo(() => {
    if (!snap) return { max: null as number | null, last: null as number | null };
    const gen = snap.generation;
    const genTicks = snap.ticks.filter(t => t.generation === gen && t.gapMs !== null);
    let max: number | null = null;
    for (const t of genTicks) {
      if (t.gapMs !== null) max = max === null ? t.gapMs : Math.max(max, t.gapMs);
    }
    const last = snap.ticks.length ? snap.ticks[snap.ticks.length - 1].gapMs : null;
    return { max, last };
  }, [snap]);

  const c = () => controllerRef.current;

  return (
    <section id="slowmo" aria-label="终点证据慢放" className="slowmo">
      <h2>终点证据慢放（16 个比赛时点 6–21 · 6 时点/秒）</h2>
      <p className="slowmo-intro">
        两轮机位同一条时点轴：顺放 / 倒放 / 暂停 / 逐帧都从<b>实际已画出的时点</b>继续；
        侧面时点 9、10 随题素材缺失，对应位置显示空缺，绝不上一帧冒充。
      </p>

      <div className="slowmo-controls" role="group" aria-label="慢放控制">
        <button
          id="start"
          type="button"
          className="slow-btn primary"
          disabled={!ready}
          onClick={() => c()?.playForward()}
          title="顺放：初始或结束时从比赛帧 6 开始完整 16 点；暂停后从当前真实画面继续"
        >
          ▶ 顺放
        </button>
        <button
          id="slow-restart"
          type="button"
          disabled={!ready}
          onClick={() => c()?.startFullRun()}
          title="无条件从首个时点（帧 6）重新开始一次完整顺放"
        >
          ↺ 从首点重播 6→21
        </button>
        <button id="reverse" type="button" disabled={!ready} onClick={() => c()?.playReverse()} title="从当前实际显示的时点倒放">
          ◀ 倒放
        </button>
        <button id="pause" type="button" disabled={!ready} onClick={() => c()?.pause()} title="暂停并作废所有排队中的旧命令">
          ❚❚ 暂停
        </button>
        <button id="step" type="button" disabled={!ready} onClick={() => c()?.stepForward()} title="转为逐帧核对：从当前画面前进一个时点（或按 → 键）">
          逐帧核对 ▸
        </button>
        <button id="step-back" type="button" disabled={!ready} onClick={() => c()?.stepBackward()} title="逐帧后退一个时点（或按 ← 键）">
          ◂ 上一时点
        </button>
      </div>

      <p id="label" className="slow-label" role="status" aria-live="polite">
        {ready
          ? `${MODE_TEXT[snap?.mode ?? 'idle']} · 时点 ${(snap?.index ?? 0) + 1}/16 · 比赛帧 ${String(currentPoint).padStart(3, '0')}${
              sideMissingHere ? ' · 侧面缺帧（显示空缺）' : ''
            }`
          : '慢放清单加载中…'}
      </p>

      <div className="panels slow-panels">
        {SLOW_CAMERAS.map(camera => {
          const rec = latest[camera];
          const isMissing = rec?.missing ?? (snap?.manifest?.cameras[camera].missing.includes(currentPoint) ?? false);
          const dataState = rec ? (rec.missing ? 'missing' : 'ok') : 'loading';
          return (
            <figure
              key={camera}
              className={`slow-figure slow-${camera}`}
              data-camera={camera}
              data-slow-camera={camera}
              data-state={dataState}
              data-point={currentPoint}
            >
              <canvas
                id={`slow-canvas-${camera}`}
                width={320}
                height={180}
                ref={el => {
                  if (camera === 'front') frontCanvasRef.current = el;
                  else sideCanvasRef.current = el;
                }}
                aria-label={`${camera} 机位慢放画面`}
              />
              <figcaption>
                <strong>{camera === 'front' ? '正面机位 front（红标）' : '侧面机位 side（蓝标）'}</strong>{' '}
                {!rec && !isMissing && '准备画面…'}
                {rec && !rec.missing && `比赛帧 ${rec.point} ✓ 回读帧号 ${rec.decoded}`}
                {rec?.missing && `比赛时点 ${rec.point} · 素材缺失，显示空缺`}
                {!rec && isMissing && `比赛时点 ${currentPoint} · 素材缺失`}
                <span className="slow-source">
                  {rec?.source ? `来源 ${rec.source}` : snap?.manifest?.cameras[camera].missing.includes(currentPoint) ? '随题连拍序列无该帧（stills.json 缺 9/10）' : ''}
                </span>
              </figcaption>
            </figure>
          );
        })}
      </div>

      <div className="slow-timeline" role="group" aria-label="16 个比赛时点（6 到 21）">
        {SLOW_POINTS.map((p, i) => {
          const sideMissing = snap?.manifest?.cameras.side.missing.includes(p) ?? false;
          const active = (snap?.index ?? 0) === i;
          return (
            <button
              key={p}
              type="button"
              id={`slow-point-${p}`}
              data-slow-point={p}
              className={`slow-point${active ? ' current' : ''}${sideMissing ? ' gap' : ''}`}
              aria-current={active}
              aria-label={`比赛时点 ${p}${sideMissing ? '，侧面缺帧' : ''}`}
              title={`比赛帧 ${p}（第 ${i + 1}/16 点）${sideMissing ? '；侧面该帧缺失' : ''}`}
              disabled={!ready}
              onClick={() => c()?.seek(i)}
            >
              {p}
              {sideMissing && <em className="gap-mark" title="侧面缺帧">缺</em>}
            </button>
          );
        })}
      </div>

      <p className="slow-telemetry" id="slow-pool">
        已解码备用画面：<b>{snap?.pool.resident ?? 0}</b>/{MAX_DECODED_FRAMES} 张（含当前显示）·
        本次最高占用 <b>{snap?.pool.peak ?? 0}</b> 张 · 累计解码 {snap?.pool.decodes ?? 0} 张 ·
        节拍 {STEP_MS.toFixed(1)} ms/点（6 点/秒）·
        最近更新间隔 {runGapStats.last === null ? '—' : `${runGapStats.last.toFixed(0)} ms`} ·
        当前世代最大间隔 {runGapStats.max === null ? '—' : `${runGapStats.max.toFixed(0)} ms`}
      </p>
      <p className="slow-note">
        说明：每次点击后的首幅正确画面、相邻更新间隔与备用池峰值均可经 <code>window.motionState()</code> /{' '}
        <code>window.__slowMo.getSnapshot()</code> 核对；停住时画布保留的就是最后一笔真实画面，可回到上方双机位核对席按原录像逐帧回查。
      </p>
    </section>
  );
}

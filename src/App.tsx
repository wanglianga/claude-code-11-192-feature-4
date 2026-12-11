import { useCallback, useEffect, useRef, useState } from 'react';
import { resetClips, type FrameResult } from './video';
import { Review, ReceiptView, type Receipt } from './review';
import { SlowMotionReview } from './slowmo/SlowMotionReview';

// 本轮给定的核对点（比赛帧，从 0 开始，24 帧/秒）。
export const CHECKPOINTS = [8, 10, 12, 32, 46, 70];

const RECEIPT_KEY = 'finish-review-receipts-v1';

function loadReceipts(): Receipt[] {
  try {
    const raw = localStorage.getItem(RECEIPT_KEY);
    return raw ? (JSON.parse(raw) as Receipt[]) : [];
  } catch {
    return [];
  }
}

export default function App() {
  const [point, setPoint] = useState(CHECKPOINTS[0]);
  const [round, setRound] = useState(1);
  // 本轮复核的帧缓存：已核对过的时点在本轮内返回时直接命中，不再下载。
  const frameCache = useRef<Map<string, FrameResult>>(new Map());
  const [receipts, setReceipts] = useState<Receipt[]>(loadReceipts);
  const [openReceiptId, setOpenReceiptId] = useState<string | null>(null);

  const sign = useCallback((receipt: Receipt) => {
    setReceipts(current => {
      // 同一轮同一时点只保留最新一次签发。
      const next = [receipt, ...current.filter(r => !(r.round === receipt.round && r.point === receipt.point))];
      try {
        localStorage.setItem(RECEIPT_KEY, JSON.stringify(next));
      } catch {
        // localStorage 写满或不可用时，凭证仍保留在当前页面状态中。
      }
      return next;
    });
    setOpenReceiptId(receipt.id);
  }, []);

  function newRound() {
    frameCache.current.clear();
    resetClips();
    setRound(r => r + 1);
    setOpenReceiptId(null);
  }

  // 键盘：←/→ 前后换点，数字键 1..6 直达对应核对点。
  // 焦点在终点证据慢放席内时，方向键交给慢放的逐帧核对，避免两套导航互相干扰。
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      if (target?.closest?.('#slowmo')) return;
      const i = CHECKPOINTS.indexOf(point);
      if (event.key === 'ArrowLeft' && i > 0) setPoint(CHECKPOINTS[i - 1]);
      else if (event.key === 'ArrowRight' && i < CHECKPOINTS.length - 1) setPoint(CHECKPOINTS[i + 1]);
      else if (/^[1-6]$/.test(event.key)) setPoint(CHECKPOINTS[Number(event.key) - 1]);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [point]);

  const openReceipt = receipts.find(r => r.id === openReceiptId) ?? null;

  return (
    <main>
      <h1>轮滑赛终点录像双机位复核席</h1>
      <nav aria-label="比赛核对点">
        {CHECKPOINTS.map((mark, i) => (
          <button
            key={mark}
            type="button"
            className={mark === point ? 'current' : ''}
            aria-current={mark === point}
            title={`核对点：比赛帧 ${mark}（快捷键 ${i + 1}）`}
            onClick={() => setPoint(mark)}
          >
            {mark}
          </button>
        ))}
        <button type="button" onClick={() => setPoint(CHECKPOINTS[Math.max(0, CHECKPOINTS.indexOf(point) - 1)])} disabled={CHECKPOINTS.indexOf(point) === 0}>
          ← 前一点
        </button>
        <button
          type="button"
          onClick={() => setPoint(CHECKPOINTS[Math.min(CHECKPOINTS.length - 1, CHECKPOINTS.indexOf(point) + 1)])}
          disabled={CHECKPOINTS.indexOf(point) === CHECKPOINTS.length - 1}
        >
          后一点 →
        </button>
        <button type="button" onClick={newRound}>
          结束本轮，开始新一轮复核
        </button>
        <a className="slow-anchor" href="#slowmo">
          终点证据慢放 ↓
        </a>
      </nav>
      <Review point={point} round={round} frameCache={frameCache} onSign={sign} />
      <SlowMotionReview />
      <section aria-label="已签凭证">
        <h2>已签凭证（{receipts.length}）</h2>
        <button id="history" type="button" disabled={receipts.length === 0} onClick={() => setOpenReceiptId(receipts[0]?.id ?? null)}>
          打开最近凭证
        </button>
        {receipts.length === 0 && <p>尚无凭证。两路画面齐备并校验通过后可签发。</p>}
        <ul>
          {receipts.map(r => (
            <li key={r.id}>
              <button type="button" onClick={() => setOpenReceiptId(r.id)}>
                打开凭证
              </button>{' '}
              比赛帧 {r.point} · 第 {r.round} 轮 · {new Date(r.signedAt).toLocaleString()}
            </li>
          ))}
        </ul>
      </section>
      {openReceipt && <ReceiptView receipt={openReceipt} onClose={() => setOpenReceiptId(null)} />}
    </main>
  );
}

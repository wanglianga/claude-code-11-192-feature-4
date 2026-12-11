// 终点证据慢放独立页（正确实现）。语义与 src/slowmo/engine.ts 一致：
// 世代令牌取消旧调度、固定节拍 6 点/秒、缺帧画空缺不冒充、解码池硬上限 6（含当前）。
(function () {
  'use strict';

  var POINTS = [];
  for (var i = 0; i < 16; i++) POINTS.push(6 + i); // 比赛时点 6..21
  var STEP_MS = 1000 / 6;
  var MAX_FRAMES = 6;
  var W = 320, H = 180;
  var CAMERAS = ['front', 'side'];
  var CAM_LABEL = { front: '正面 front（红标）', side: '侧面 side（蓝标）' };

  var manifestUrl = new URL('../slowmo/manifest.json', document.baseURI).href;
  var manifest = null;

  // ---- 像素回读 ----
  function decodeStrip(ctx) {
    var frame = 0;
    for (var k = 0; k < 7; k++) {
      var d = ctx.getImageData(13 + 16 * k - 2, 168, 5, 5).data;
      var sum = 0, n = d.length / 4;
      for (var i = 0; i < d.length; i += 4) sum += (d[i] + d[i + 1] + d[i + 2]) / 3;
      if (sum / n > 128) frame += 1 << k;
    }
    return frame;
  }
  function badgeColor(ctx) {
    var d = ctx.getImageData(10, 12, 1, 1).data;
    return [d[0], d[1], d[2], d[3]];
  }
  function paintVacancy(ctx, point, camera) {
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#101828';
    ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = 'rgba(148,163,184,0.18)';
    ctx.lineWidth = 2;
    for (var x = -H; x < W + H; x += 18) {
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x + H, H); ctx.stroke();
    }
    ctx.textAlign = 'center';
    ctx.fillStyle = '#f87171';
    ctx.font = 'bold 30px system-ui, sans-serif';
    ctx.fillText('缺 帧', W / 2, 78);
    ctx.fillStyle = '#e2e8f0';
    ctx.font = 'bold 18px system-ui, sans-serif';
    ctx.fillText('比赛时点 ' + point + ' 无' + (camera === 'side' ? '侧面' : '正面') + '画面', W / 2, 112);
    ctx.fillStyle = '#94a3b8';
    ctx.font = '13px system-ui, sans-serif';
    ctx.fillText('MISSING FRAME · 不得以相邻帧顶替', W / 2, 138);
    ctx.textAlign = 'left';
  }

  // ---- 有界解码池 ----
  function Pool() {
    this.entries = new Map();
    this.inflight = new Map();
    this.pinned = new Set();
    this.peak = 0;
    this.decodes = 0;
  }
  Pool.prototype.pin = function (keys) { this.pinned = new Set(keys); };
  Pool.prototype.snapshot = function () {
    return { resident: this.entries.size, peak: this.peak, max: MAX_FRAMES, decodes: this.decodes, keys: Array.from(this.entries.keys()) };
  };
  function loadDecodedImage(url, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.decoding = 'async';
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return; settled = true; reject(new Error('decode timeout ' + url));
      }, timeoutMs || 5000);
      img.onload = function () {
        if (settled) return;
        var done = function () { if (settled) return; settled = true; clearTimeout(timer); resolve(img); };
        if (typeof img.decode === 'function') img.decode().then(done, done); else done();
      };
      img.onerror = function () {
        if (settled) return; settled = true; clearTimeout(timer); reject(new Error('load error ' + url));
      };
      img.src = url;
    });
  }

  Pool.prototype.acquire = function (key, url) {
    var self = this;
    var hit = this.entries.get(key);
    if (hit) return Promise.resolve(hit.img);
    var flying = this.inflight.get(key);
    if (flying) return flying;
    var task = (async function () {
      var lastErr = null;
      for (var attempt = 0; attempt < 3; attempt++) {
        try {
          var img = await loadDecodedImage(url);
          self.decodes++;
          self.entries.set(key, { img: img, key: key });
          self.inflight.delete(key);
          self.evict();
          if (self.entries.size > self.peak) self.peak = self.entries.size;
          return img;
        } catch (e) {
          lastErr = e;
          await new Promise(function (r) { setTimeout(r, 60 * (attempt + 1)); });
        }
      }
      self.inflight.delete(key);
      throw lastErr || new Error('decode failed ' + key);
    })();
    this.inflight.set(key, task);
    task.catch(function () { self.inflight.delete(key); });
    return task;
  };
  Pool.prototype.evict = function () {
    while (this.entries.size > MAX_FRAMES) {
      var victim = null;
      var keys = this.entries.keys();
      var step = keys.next();
      while (!step.done) {
        if (!this.pinned.has(step.value)) { victim = step.value; break; }
        step = keys.next();
      }
      if (!victim) break; // 全部被固定（当前双机位 ≤2 张，不会发生）
      this.entries.delete(victim);
    }
  };

  // ---- 控制器 ----
  var canvases = { front: document.getElementById('canvas-front'), side: document.getElementById('canvas-side') };
  var figs = { front: document.getElementById('fig-front'), side: document.getElementById('fig-side') };
  var caps = { front: document.getElementById('cap-front'), side: document.getElementById('cap-side') };
  var labelEl = document.getElementById('label');
  var telemetryEl = document.getElementById('telemetry');
  var timelineEl = document.getElementById('timeline');

  var pool = new Pool();
  var mode = 'idle';           // idle|forward|reverse|paused|ended
  var index = 0;
  var generation = 0;
  var timer = null;
  var cadence = null;
  var ticks = [];
  var draws = [];
  var seq = 0;
  var lastTickAt = null;

  function sourceFor(camera, point) {
    return (manifest && manifest.cameras[camera].files[String(point)]) || null;
  }
  function assetUrl(meta) { return new URL(meta.path, manifestUrl).href; }
  function keyOf(camera, point) { return camera + ':' + point; }

  function bump() {
    generation++;
    if (timer !== null) { clearTimeout(timer); timer = null; }
  }

  function renderIndex(i, reason, gen) {
    if (!manifest) return Promise.resolve(null);
    var point = POINTS[i];
    var targetKeys = [];
    CAMERAS.forEach(function (cam) { if (sourceFor(cam, point)) targetKeys.push(keyOf(cam, point)); });
    pool.pin(targetKeys);

    var prepared = CAMERAS.map(function (cam) {
      var meta = sourceFor(cam, point);
      return { cam: cam, meta: meta, img: null, load: meta ? pool.acquire(keyOf(cam, point), assetUrl(meta)).catch(function () { return null; }) : Promise.resolve(null) };
    });
    return Promise.all(prepared.map(function (p) { return p.load.then(function (img) { p.img = img; }); })).then(function () {
      if (gen !== generation) return null; // 旧命令：落笔前取消
      var records = [];
      prepared.forEach(function (p) {
        var ctx = canvases[p.cam].getContext('2d', { willReadFrequently: true });
        var missing = !p.meta || !p.img;
        var at = performance.now();
        ctx.clearRect(0, 0, W, H);
        if (missing) paintVacancy(ctx, point, p.cam);
        else ctx.drawImage(p.img, 0, 0, W, H);
        var decoded = missing ? null : decodeStrip(ctx);
        var color = missing ? null : badgeColor(ctx);
        var rec = { camera: p.cam, index: i, point: point, missing: missing, decoded: decoded, color: color, at: at, source: p.meta ? p.meta.path : null };
        records.push(rec);
        draws.push(rec);
        figs[p.cam].dataset.state = missing ? 'missing' : 'ok';
        caps[p.cam].textContent = missing
          ? '比赛时点 ' + point + ' · 素材缺失，显示空缺'
          : '比赛帧 ' + point + ' ✓ 回读 ' + decoded + ' · ' + (p.meta.path || '');
      });
      var now = records[0] ? records[0].at : performance.now();
      var gap = lastTickAt === null ? null : now - lastTickAt;
      lastTickAt = now;
      var tick = { seq: ++seq, generation: gen, reason: reason, mode: mode, index: i, point: point, at: now, gapMs: gap, cameras: records };
      ticks.push(tick);
      syncUi();
      return tick;
    });
  }

  function prefetchWindow(i, dir) {
    for (var ahead = 1; ahead <= 2; ahead++) {
      var j = i + dir * ahead;
      if (j < 0 || j >= POINTS.length) continue;
      var p = POINTS[j];
      CAMERAS.forEach(function (cam) {
        var meta = sourceFor(cam, p);
        if (meta) pool.acquire(keyOf(cam, p), assetUrl(meta)).catch(function () {});
      });
    }
  }

  function scheduleCadence(gen) {
    if (!cadence || gen !== generation) return;
    var beat = cadence.done + 1;
    var target = cadence.anchorAt + beat * STEP_MS;
    var delay = Math.max(0, target - performance.now());
    timer = setTimeout(function () { timer = null; advance(gen); }, delay);
  }

  function advance(gen) {
    if (gen !== generation) return;
    var c = cadence;
    if (!c) return;
    var next = index + c.dir;
    if (next < 0 || next >= POINTS.length) {
      cadence = null;
      mode = c.dir === 1 ? 'ended' : 'paused';
      syncUi();
      return;
    }
    renderIndex(next, c.dir === 1 ? 'forward' : 'reverse', gen).then(function (tick) {
      if (!tick || gen !== generation || cadence !== c) return;
      index = next;
      c.done++;
      syncUi();
      prefetchWindow(next, c.dir);
      scheduleCadence(gen);
    });
  }

  function startFull() {
    bump();
    var gen = generation;
    mode = 'forward'; index = 0; lastTickAt = null; cadence = null;
    syncUi();
    renderIndex(0, 'start', gen).then(function (tick) {
      if (!tick || gen !== generation) return;
      index = 0;
      cadence = { anchorAt: tick.at, anchorIndex: 0, dir: 1, done: 0 };
      syncUi();
      prefetchWindow(0, 1);
      scheduleCadence(gen);
    });
  }
  function beginCadence(m, dir) {
    bump();
    var gen = generation;
    mode = m;
    cadence = { anchorAt: performance.now(), anchorIndex: index, dir: dir, done: 0 };
    syncUi();
    prefetchWindow(index, dir);
    scheduleCadence(gen);
  }
  function pause() { bump(); mode = 'paused'; cadence = null; syncUi(); }
  function step(dir) {
    bump();
    var gen = generation;
    cadence = null;
    var next = Math.min(POINTS.length - 1, Math.max(0, index + dir));
    mode = 'paused';
    if (next === index) { syncUi(); return; }
    renderIndex(next, dir === 1 ? 'step-fwd' : 'step-back', gen).then(function (tick) {
      if (!tick || gen !== generation) return;
      index = next; syncUi();
    });
  }
  function seek(i) {
    i = Math.min(POINTS.length - 1, Math.max(0, i | 0));
    bump();
    var gen = generation;
    cadence = null; mode = 'paused';
    if (i === index) { syncUi(); return; }
    renderIndex(i, 'seek', gen).then(function (tick) {
      if (!tick || gen !== generation) return;
      index = i; syncUi();
    });
  }

  // ---- UI 同步 ----
  var MODE_TEXT = { idle: '待播放', forward: '顺放中', reverse: '倒放中', paused: '已暂停', ended: '顺放结束' };
  function syncUi() {
    var p = POINTS[index];
    var sideMissing = manifest && manifest.cameras.side.missing.indexOf(p) !== -1;
    labelEl.textContent = MODE_TEXT[mode] + ' · 时点 ' + (index + 1) + '/16 · 比赛帧 ' + String(p).padStart(3, '0') +
      (sideMissing ? ' · 侧面缺帧（显示空缺）' : '');
    telemetryEl.textContent = '已解码备用画面：' + pool.snapshot().resident + '/' + MAX_FRAMES +
      '（含当前显示）· 本次最高占用 ' + pool.peak + ' 张 · 累计解码 ' + pool.decodes + ' 张 · 节拍 ' + STEP_MS.toFixed(1) + ' ms/点';
    var btns = timelineEl.querySelectorAll('button');
    btns.forEach(function (b, i) { b.classList.toggle('current', i === index); b.setAttribute('aria-current', i === index ? 'true' : 'false'); });
  }

  // 时点条（依赖清单中的缺帧标记，故在清单加载后构建）
  function buildTimeline() {
    timelineEl.innerHTML = '';
    POINTS.forEach(function (p, i) {
      var b = document.createElement('button');
      b.type = 'button'; b.textContent = String(p);
      var gap = manifest && manifest.cameras.side.missing.indexOf(p) !== -1;
      if (gap) {
        b.classList.add('gap');
        var em = document.createElement('em'); em.className = 'gap-mark'; em.textContent = '缺'; b.appendChild(em);
      }
      b.setAttribute('aria-label', '比赛时点 ' + p + (gap ? '，侧面缺帧' : ''));
      b.addEventListener('click', function () { seek(i); });
      timelineEl.appendChild(b);
    });
  }

  document.getElementById('start').addEventListener('click', startFull);
  document.getElementById('reverse').addEventListener('click', function () { if (mode !== 'reverse') beginCadence('reverse', -1); });
  document.getElementById('pause').addEventListener('click', pause);
  document.getElementById('step').addEventListener('click', function () { step(1); });
  document.getElementById('step-back').addEventListener('click', function () { step(-1); });
  window.addEventListener('keydown', function (e) {
    if (e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
    if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
    else if (e.key === ' ') { e.preventDefault(); if (mode === 'forward' || mode === 'reverse') pause(); else if (mode === 'paused') beginCadence('forward', 1); }
  });

  // ---- 验收钩子（兼容随题 motion 样例 window.motionState） ----
  function fixture(d) {
    return { frame: d.point, pixels: d.decoded, at: d.at, color: d.color, missing: d.missing, camera: d.camera, index: d.index };
  }
  window.motionState = function () {
    var front = draws.filter(function (d) { return d.camera === 'front'; }).map(fixture);
    var side = draws.filter(function (d) { return d.camera === 'side'; }).map(fixture);
    return {
      displayed: front, displayedFront: front, displayedSide: side,
      peak: pool.peak, decodes: pool.decodes, resident: pool.snapshot().resident, max: MAX_FRAMES,
      mode: mode, index: index, point: POINTS[index], generation: generation,
      ticks: ticks.slice(), pool: pool.snapshot(),
    };
  };
  window.__slowMo = {
    getSnapshot: function () { return { ready: !!manifest, mode: mode, index: index, point: POINTS[index], generation: generation, pool: pool.snapshot(), ticks: ticks.slice(), draws: draws.slice(), manifest: manifest }; },
    startFullRun: startFull, playReverse: function () { beginCadence('reverse', -1); }, pause: pause,
    stepForward: function () { step(1); }, seek: seek,
  };

  fetch(manifestUrl).then(function (r) { return r.json(); }).then(function (m) {
    manifest = m;
    buildTimeline();
    syncUi();
    return renderIndex(0, 'init', generation);
  }).then(function () { syncUi(); }).catch(function (err) {
    labelEl.textContent = '慢放清单加载失败：' + (err && err.message ? err.message : err);
    console.error(err);
  });
})();

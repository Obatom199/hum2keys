/* HumKeys app: UI, recording flow, piano roll, playback, export, Supabase save */
(function () {
  'use strict';
  const HK = window.HK;
  const M = HK.music;
  const A = HK.audio;
  const $ = (id) => document.getElementById(id);

  const PXB = 48; // pixels per beat
  const ROW = 16; // pixels per pitch row
  const KEYW = 46;
  const MAX_REC_SECONDS = 90;

  const DEF = {
    title: '',
    tonic: 0,
    mode: 'major',
    autoKey: true,
    snap: true,
    tempo: 90,
    grid: 0.5,
    countIn: true,
    hpClick: false,
    sens: 0.012,
    minNote: 90,
    autoTune: true,
    instrument: 'piano',
    chordsOn: true,
    chordStyle: 'pulse',
    slotBeats: 4,
    bassOn: true,
    bassStyle: 'fifth',
    vols: { mel: 0.9, chd: 0.55, bas: 0.8 },
    clickPlay: false,
    loop: false,
    projectId: null,
    edited: false,
    notes: [],
    overrides: {},
  };

  /* ---------- state ---------- */
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 3) | 8).toString(16);
    });
  }

  function loadState() {
    let d = {};
    try {
      d = JSON.parse(localStorage.getItem('humkeys.draft') || '{}');
    } catch (e) {}
    const s = Object.assign({}, DEF, d);
    s.vols = Object.assign({}, DEF.vols, d.vols || {});
    s.overrides = d.overrides || {};
    s.notes = (d.notes || []).map((n) => ({ id: M.nid(), midi: n.midi, start: n.start, dur: n.dur, vel: n.vel || 90 }));
    return s;
  }

  let S = loadState();
  let acc = null;
  let view = { lo: 55, hi: 79, viewBeats: 8 };
  let sel = null;
  let undo = [];
  let lastFrames = null;
  let recTempo = S.tempo;
  let playing = null;
  let rafPlay = 0;
  let recording = false;
  let rec = null;
  let saveT = 0;

  function getDeviceId() {
    let id = null;
    try {
      id = localStorage.getItem('humkeys.device');
    } catch (e) {}
    if (!id) {
      id = uuid();
      try {
        localStorage.setItem('humkeys.device', id);
      } catch (e) {}
    }
    return id;
  }
  const deviceId = getDeviceId();

  const CFG = window.HK_CONFIG || {};
  let sb = null;
  try {
    if (window.supabase && CFG.SUPABASE_URL && CFG.SUPABASE_KEY) {
      sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_KEY, {
        global: { headers: { 'x-device-id': deviceId } },
        auth: { persistSession: false, autoRefreshToken: false },
      });
    }
  } catch (e) {
    sb = null;
  }

  function save() {
    clearTimeout(saveT);
    saveT = setTimeout(() => {
      try {
        localStorage.setItem('humkeys.draft', JSON.stringify(S));
      } catch (e) {}
    }, 300);
  }

  /* ---------- small helpers ---------- */
  let toastT = 0;
  function toast(msg, ms) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('on');
    clearTimeout(toastT);
    toastT = setTimeout(() => el.classList.remove('on'), ms || 3200);
  }
  const flats = () => M.useFlats(S.tonic, S.mode);
  const keyLabel = () => M.pcName(S.tonic, flats()) + ' ' + S.mode;
  const slug = () => (S.title || 'my-hum').trim().replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'my-hum';

  function download(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      a.remove();
      URL.revokeObjectURL(url);
    }, 4000);
  }

  function pushUndo() {
    undo.push(JSON.stringify(S.notes));
    if (undo.length > 30) undo.shift();
  }

  /* ---------- accompaniment ---------- */
  function rebuildAcc() {
    if (!S.notes.length) {
      acc = null;
      return;
    }
    acc = M.buildAccompaniment(S.notes, {
      tonic: S.tonic,
      mode: S.mode,
      slotBeats: S.slotBeats,
      overrides: S.overrides,
      chordStyle: S.chordStyle,
      bassStyle: S.bassStyle,
    });
  }

  function fixOverlaps() {
    S.notes.sort((a, b) => a.start - b.start);
    for (let i = 0; i < S.notes.length - 1; i++) {
      const a = S.notes[i];
      const b = S.notes[i + 1];
      if (a.start + a.dur > b.start + 1e-6) a.dur = Math.max(0.0625, b.start - a.start);
    }
  }

  /* ---------- analysis ---------- */
  function runAnalysis() {
    if (!lastFrames) return;
    const voiced = lastFrames.filter((f) => f.f != null).length;
    if (voiced < 6) {
      toast("I couldn't hear a clear hum. Try humming a bit louder or closer, or raise the mic sensitivity under Advanced.", 5000);
      return;
    }
    const res = M.analyze(lastFrames, {
      tonic: S.tonic,
      mode: S.mode,
      autoKey: S.autoKey,
      snap: S.snap,
      tempo: recTempo,
      grid: S.grid,
      minNote: S.minNote / 1000,
      autoTune: S.autoTune,
    });
    if (!res.notes.length) {
      toast('No steady notes found. Try holding each note a little longer.', 4500);
      return;
    }
    if (S.notes.length) pushUndo();
    S.notes = res.notes;
    S.overrides = {};
    S.edited = false;
    sel = null;
    if (S.autoKey && res.detected) {
      S.tonic = res.tonic;
      S.mode = res.mode;
    }
    rebuildAcc();
    syncControls();
    renderAll();
    save();
    const tune = Math.abs(res.offsetCents) >= 15 ? ' You were about ' + Math.abs(res.offsetCents) + ' cents ' + (res.offsetCents > 0 ? 'sharp' : 'flat') + ', so I tuned it.' : '';
    toast(S.notes.length + ' notes in ' + keyLabel() + '.' + tune, 4500);
    setTimeout(() => $('rollScroll').scrollIntoView({ behavior: 'smooth', block: 'center' }), 150);
  }

  function settingsChanged(reanalyze) {
    if (reanalyze && lastFrames) {
      if (!S.edited) {
        runAnalysis();
        return;
      }
      toast('Saved. Tap Re-analyze to apply it to your hum (this replaces your edits).', 4500);
    }
    rebuildAcc();
    renderAll();
    save();
  }

  /* ---------- recording ---------- */
  async function startRec() {
    if (recording) return;
    if (playing) stopPlay();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast('The mic needs a secure page. Open the https link of the app.', 5000);
      return;
    }
    try {
      await A.ensure();
      A.silentPlay(false);
      A.session('play-and-record');
      rec = { frames: [], ready: false, hist: [], maxR: 0, t0: 0, tStart: 0, lastBeat: -1 };
      await HK.mic.start({ gate: S.sens, onFrame });
    } catch (e) {
      rec = null;
      toast(e && e.name === 'NotAllowedError' ? 'Microphone is blocked. Allow mic access for this site in your browser settings.' : 'Could not start the mic. ' + (e && e.message ? e.message : ''), 5500);
      return;
    }
    recording = true;
    recTempo = S.tempo;
    const ctx = A.ctx;
    const spb = 60 / S.tempo;
    const lead = S.countIn ? 4 : 0;
    rec.t0 = ctx.currentTime + 0.1;
    rec.tStart = rec.t0 + lead * spb;
    rec.lead = lead;
    rec.spb = spb;
    rec.ready = true;
    $('recOverlay').classList.add('on');
    $('recNote').textContent = '–';
    $('recHz').textContent = S.countIn ? 'Get ready, then hum on beat 1' : 'Hum now';
    $('recHint').textContent = S.hpClick ? 'Click is on, so keep headphones in.' : 'Visual beat only, so nothing leaks into the mic.';
    drawLiveKeys(null);

    if (S.hpClick) {
      let nextClick = 0;
      rec.clickTimer = setInterval(() => {
        const horizon = ctx.currentTime + 0.3;
        while (rec.t0 + nextClick * spb < horizon) {
          A.click(rec.t0 + nextClick * spb, (nextClick - lead) % 4 === 0 || nextClick === 0);
          nextClick++;
        }
      }, 80);
    }
    const loop = () => {
      if (!recording) return;
      recUi();
      rec.raf = requestAnimationFrame(loop);
    };
    loop();
  }

  function recUi() {
    const now = A.ctx.currentTime;
    const beat = Math.floor((now - rec.t0) / rec.spb);
    const cnt = $('recCount');
    const dots = $('recDots').children;
    if (now < rec.tStart) {
      const left = rec.lead - beat;
      if (beat !== rec.lastBeat) {
        cnt.textContent = left > 0 ? String(left) : '';
        cnt.classList.remove('pulse');
        void cnt.offsetWidth;
        cnt.classList.add('pulse');
      }
      for (let i = 0; i < 4; i++) dots[i].classList.toggle('on', beat >= 0 && i === beat % 4);
      $('recTimer').textContent = '0:00';
    } else {
      const el = now - rec.tStart;
      const b = Math.floor(el / rec.spb);
      if (b !== rec.lastBeat) {
        cnt.textContent = 'REC';
        cnt.classList.remove('pulse');
        void cnt.offsetWidth;
        cnt.classList.add('pulse');
      }
      for (let i = 0; i < 4; i++) dots[i].classList.toggle('on', i === b % 4);
      rec.lastBeat = b;
      const sec = Math.floor(el);
      $('recTimer').textContent = Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
      if (el > MAX_REC_SECONDS) stopRec();
      return;
    }
    rec.lastBeat = beat;
  }

  function onFrame(fr) {
    if (!rec || !rec.ready) return;
    rec.maxR = Math.max(rec.maxR, fr.r);
    $('recLevel').style.width = Math.min(100, fr.r * 700) + '%';
    if (fr.f != null) {
      rec.hist.push(fr.f);
      if (rec.hist.length > 5) rec.hist.shift();
      const s = rec.hist.slice().sort((a, b) => a - b);
      const med = s[Math.floor(s.length / 2)];
      const nearest = Math.round(med);
      const cents = (med - nearest) * 100;
      $('recNote').textContent = M.noteName(nearest, flats());
      $('recHz').textContent = (cents >= 0 ? '+' : '') + Math.round(cents) + ' cents';
      $('meterNeedle').style.left = 50 + Math.max(-50, Math.min(50, cents)) + '%';
      drawLiveKeys(nearest);
    } else {
      rec.hist.length = 0;
      $('recNote').textContent = '–';
      $('recHz').textContent = rec.maxR < 0.004 ? 'I cannot hear you yet. Hum a little louder.' : 'Hum a note';
      $('meterNeedle').style.left = '50%';
      drawLiveKeys(null);
    }
    if (fr.t >= rec.tStart) rec.frames.push({ t: fr.t - rec.tStart, f: fr.f, r: fr.r });
  }

  function stopRec() {
    if (!recording) return;
    recording = false;
    HK.mic.stop();
    clearInterval(rec.clickTimer);
    cancelAnimationFrame(rec.raf);
    $('recOverlay').classList.remove('on');
    A.session('playback');
    lastFrames = rec.frames;
    rec = null;
    runAnalysis();
    updateButtons();
  }

  function drawLiveKeys(active) {
    const cv = $('recKeys');
    const w = cv.clientWidth || 320;
    const h = cv.clientHeight || 112;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
    }
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const lo = 48;
    const hi = 84;
    const whiteIdx = {};
    let nW = 0;
    for (let m = lo; m <= hi; m++) {
      if (!M.BLACK_PC.includes(m % 12)) whiteIdx[m] = nW++;
    }
    const ww = w / nW;
    const scale = S.autoKey ? null : M.scalePcs(S.tonic, S.mode);
    for (let m = lo; m <= hi; m++) {
      if (whiteIdx[m] === undefined) continue;
      const x = whiteIdx[m] * ww;
      const on = active === m;
      g.fillStyle = on ? '#ff3d9a' : '#f6f2ff';
      g.fillRect(x + 1, 0, ww - 2, h);
      if (scale && scale.includes(m % 12)) {
        g.fillStyle = m % 12 === S.tonic ? '#ff3d9a' : '#9b5cff';
        g.beginPath();
        g.arc(x + ww / 2, h - 18, 3, 0, 7);
        g.fill();
      }
      if (m % 12 === 0) {
        g.fillStyle = on ? '#fff' : '#3b2a6b';
        g.font = '600 9px Outfit, sans-serif';
        g.textAlign = 'center';
        g.fillText('C' + (Math.floor(m / 12) - 1), x + ww / 2, h - 5);
      }
    }
    for (let m = lo; m <= hi; m++) {
      if (whiteIdx[m] !== undefined) continue;
      const x = whiteIdx[m - 1] * ww + ww - (ww * 0.6) / 2;
      const on = active === m;
      g.fillStyle = on ? '#ff3d9a' : '#1c1238';
      g.fillRect(x, 0, ww * 0.6, h * 0.6);
      if (scale && scale.includes(m % 12)) {
        g.fillStyle = '#9b5cff';
        g.beginPath();
        g.arc(x + (ww * 0.6) / 2, h * 0.6 - 8, 2.5, 0, 7);
        g.fill();
      }
    }
  }

  /* ---------- piano roll ---------- */
  function drawRoll() {
    const notes = S.notes;
    const total = acc ? acc.totalBeats : 8;
    const viewBeats = Math.max(8, total + 4);
    let lo = 57;
    let hi = 79;
    if (notes.length) {
      lo = Math.min.apply(null, notes.map((n) => n.midi)) - 4;
      hi = Math.max.apply(null, notes.map((n) => n.midi)) + 4;
    }
    while (hi - lo < 16) {
      lo--;
      hi++;
    }
    lo = Math.max(21, lo);
    hi = Math.min(108, hi);
    view = { lo, hi, viewBeats };
    const rows = hi - lo + 1;
    const H = rows * ROW;
    const W = viewBeats * PXB;
    const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 8000 / W, 3));
    const fl = flats();
    const scale = M.scalePcs(S.tonic, S.mode);

    const cv = $('rollCanvas');
    cv.width = Math.round(W * dpr);
    cv.height = Math.round(H * dpr);
    cv.style.width = W + 'px';
    cv.style.height = H + 'px';
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    for (let m = hi; m >= lo; m--) {
      const y = (hi - m) * ROW;
      const pc = m % 12;
      g.fillStyle = M.BLACK_PC.includes(pc) ? 'rgba(0,0,0,.30)' : 'rgba(255,255,255,.03)';
      g.fillRect(0, y, W, ROW);
      if (scale.includes(pc)) {
        g.fillStyle = pc === S.tonic ? 'rgba(255,61,154,.17)' : 'rgba(155,92,255,.11)';
        g.fillRect(0, y, W, ROW);
      }
      if (pc === 0) {
        g.fillStyle = 'rgba(255,255,255,.14)';
        g.fillRect(0, y + ROW - 1, W, 1);
      }
    }
    for (let b = 0; b <= viewBeats; b++) {
      g.fillStyle = b % 4 === 0 ? 'rgba(255,255,255,.24)' : 'rgba(255,255,255,.08)';
      g.fillRect(b * PXB, 0, 1, H);
      if (S.grid > 0 && S.grid < 1) {
        for (let k = S.grid; k < 1; k += S.grid) {
          g.fillStyle = 'rgba(255,255,255,.04)';
          g.fillRect(b * PXB + k * PXB, 0, 1, H);
        }
      }
    }
    if (acc) {
      g.fillStyle = 'rgba(0,0,0,.28)';
      g.fillRect(acc.totalBeats * PXB, 0, W - acc.totalBeats * PXB, H);
    }
    notes.forEach((n) => {
      const x = n.start * PXB;
      const w = Math.max(5, n.dur * PXB - 2);
      const y = (hi - n.midi) * ROW + 1;
      const isSel = n.id === sel;
      const grad = g.createLinearGradient(x, y, x + w, y);
      grad.addColorStop(0, isSel ? '#ff3d9a' : '#27e3ff');
      grad.addColorStop(1, isSel ? '#ffa23a' : '#3a7bff');
      g.fillStyle = grad;
      g.beginPath();
      if (g.roundRect) g.roundRect(x, y, w, ROW - 2, 5);
      else g.rect(x, y, w, ROW - 2);
      g.fill();
      if (isSel) {
        g.strokeStyle = '#fff';
        g.lineWidth = 2;
        g.stroke();
      }
      if (w > 30) {
        g.fillStyle = '#0a0618';
        g.font = '700 10px Outfit, sans-serif';
        g.textAlign = 'left';
        g.fillText(M.noteName(n.midi, fl), x + 5, y + 11);
      }
    });

    const kc = $('keysCanvas');
    kc.width = Math.round(KEYW * dpr);
    kc.height = Math.round(H * dpr);
    kc.style.width = KEYW + 'px';
    kc.style.height = H + 'px';
    const k = kc.getContext('2d');
    k.setTransform(dpr, 0, 0, dpr, 0, 0);
    for (let m = hi; m >= lo; m--) {
      const y = (hi - m) * ROW;
      const black = M.BLACK_PC.includes(m % 12);
      k.fillStyle = black ? '#2a1f4d' : '#f6f2ff';
      k.fillRect(0, y, KEYW, ROW);
      k.fillStyle = 'rgba(0,0,0,.18)';
      k.fillRect(0, y + ROW - 1, KEYW, 1);
      if (scale.includes(m % 12)) {
        k.fillStyle = m % 12 === S.tonic ? '#ff3d9a' : '#9b5cff';
        k.fillRect(KEYW - 5, y + 3, 3, ROW - 6);
      }
      k.fillStyle = black ? '#cfc3ff' : '#3b2a6b';
      k.font = '600 10px Outfit, sans-serif';
      k.textAlign = 'left';
      k.fillText(M.noteName(m, fl), 4, y + 11);
    }
    $('gridCol').style.width = W + 'px';
    $('keysSpacer').style.height = '40px';
  }

  function renderChordStrip() {
    const el = $('chordStrip');
    el.innerHTML = '';
    el.style.width = view.viewBeats * PXB + 'px';
    if (!acc) return;
    acc.slots.forEach((sl, i) => {
      const ch = acc.chords[sl.idx];
      const b = document.createElement('button');
      b.className = 'chord d' + ch.deg + (S.chordsOn ? '' : ' off');
      b.style.left = sl.start * PXB + 1 + 'px';
      b.style.width = sl.len * PXB - 3 + 'px';
      b.innerHTML = '<span>' + ch.name + '</span><small>' + ch.roman + '</small>';
      b.addEventListener('click', () => {
        const pos = sl.rank.indexOf(sl.idx);
        const next = sl.rank[(pos + 1) % sl.rank.length];
        S.overrides[i] = next;
        rebuildAcc();
        renderChordStrip();
        save();
        A.ensure()
          .then(() => {
            const c = acc.chords[next];
            A.previewChord(M.voiceChord(c, null).midis);
          })
          .catch(() => {});
      });
      el.appendChild(b);
    });
  }

  function updateSel() {
    const n = S.notes.find((x) => x.id === sel);
    $('editBar').hidden = !n;
    if (n) {
      const len = n.dur >= 1 ? n.dur + ' beat' + (n.dur === 1 ? '' : 's') : n.dur + ' beat';
      $('selInfo').textContent = M.noteName(n.midi, flats()) + '  |  beat ' + (n.start + 1) + '  |  ' + len;
    }
  }

  function updateHero() {
    $('heroKey').textContent = keyLabel();
    $('heroTempo').textContent = S.tempo + ' BPM';
    $('heroNotes').textContent = S.notes.length;
    $('btnReanalyze').hidden = !lastFrames;
  }

  function updateButtons() {
    $('btnLoop').classList.toggle('on', S.loop);
    $('btnUndo').disabled = undo.length === 0;
    $('icoPlay').hidden = !!playing;
    $('icoStop').hidden = !playing;
  }

  function renderAll() {
    drawRoll();
    renderChordStrip();
    updateSel();
    updateHero();
    updateButtons();
  }

  function syncControls() {
    $('keyTonic').value = S.tonic;
    $('keyMode').value = S.mode;
    $('autoKey').checked = S.autoKey;
    $('snap').checked = S.snap;
    $('tempo').value = S.tempo;
    $('tempoVal').textContent = S.tempo;
    $('grid').value = String(S.grid);
    $('countIn').checked = S.countIn;
    $('hpClick').checked = S.hpClick;
    $('sens').value = Math.round(S.sens * 1000);
    $('sensVal').textContent = Math.round(S.sens * 1000);
    $('minNote').value = S.minNote;
    $('minNoteVal').textContent = S.minNote;
    $('autoTune').checked = S.autoTune;
    $('instrument').value = S.instrument;
    $('chordsOn').checked = S.chordsOn;
    $('chordStyle').value = S.chordStyle;
    $('slotBeats').value = String(S.slotBeats);
    $('bassOn').checked = S.bassOn;
    $('bassStyle').value = S.bassStyle;
    $('volMel').value = S.vols.mel;
    $('volChd').value = S.vols.chd;
    $('volBas').value = S.vols.bas;
    $('clickPlay').checked = S.clickPlay;
    $('title').value = S.title;
  }

  /* ---------- roll interaction ---------- */
  function selNote() {
    return S.notes.find((n) => n.id === sel);
  }

  function afterEdit() {
    S.edited = true;
    rebuildAcc();
    renderAll();
    save();
  }

  function preview(midi) {
    A.ensure().then(() => A.preview(midi, S.instrument)).catch(() => {});
  }

  function onRollClick(e) {
    const x = e.offsetX;
    const y = e.offsetY;
    const beat = x / PXB;
    const midi = view.hi - Math.floor(y / ROW);
    const hit = S.notes.find((n) => beat >= n.start && beat < n.start + n.dur);
    if (hit) {
      if (hit.midi === midi) {
        sel = hit.id;
        preview(hit.midi);
        renderAll();
      } else {
        pushUndo();
        hit.midi = S.snap ? M.snapToScale(midi, S.tonic, S.mode) : midi;
        sel = hit.id;
        preview(hit.midi);
        afterEdit();
      }
      return;
    }
    const step = S.grid > 0 ? S.grid : 0.25;
    const start = Math.floor(beat / step + 1e-6) * step;
    let dur = Math.max(step, 0.5);
    const next = S.notes.filter((n) => n.start > start).sort((a, b) => a.start - b.start)[0];
    if (next) dur = Math.min(dur, next.start - start);
    if (dur < 0.0625) return;
    pushUndo();
    const note = { id: M.nid(), midi: S.snap ? M.snapToScale(midi, S.tonic, S.mode) : midi, start, dur, vel: 90 };
    S.notes.push(note);
    sel = note.id;
    fixOverlaps();
    preview(note.midi);
    afterEdit();
  }

  function editNote(fn) {
    const n = selNote();
    if (!n) return;
    pushUndo();
    fn(n);
    fixOverlaps();
    afterEdit();
  }

  function movePitch(dir) {
    editNote((n) => {
      n.midi = Math.max(24, Math.min(100, S.snap ? M.stepInScale(n.midi, dir, S.tonic, S.mode) : n.midi + dir));
      preview(n.midi);
    });
  }

  function moveTime(dir) {
    const step = S.grid > 0 ? S.grid : 0.25;
    const n = selNote();
    if (!n) return;
    const ns = Math.max(0, Math.round((n.start + dir * step) / step) * step);
    if (S.notes.some((o) => o !== n && Math.abs(o.start - ns) < 1e-6)) {
      toast('Another note starts there.');
      return;
    }
    editNote((x) => (x.start = ns));
  }

  function changeLen(dir) {
    const step = S.grid > 0 ? S.grid : 0.25;
    editNote((n) => {
      let d = Math.max(step, Math.round((n.dur + dir * step) / step) * step);
      const next = S.notes.filter((o) => o.start > n.start).sort((a, b) => a.start - b.start)[0];
      if (next) d = Math.min(d, next.start - n.start);
      n.dur = d;
    });
  }

  function deleteNote() {
    if (!selNote()) return;
    pushUndo();
    S.notes = S.notes.filter((n) => n.id !== sel);
    sel = null;
    afterEdit();
  }

  function doUndo() {
    if (!undo.length) return;
    S.notes = JSON.parse(undo.pop());
    sel = null;
    S.edited = true;
    rebuildAcc();
    renderAll();
    save();
  }

  /* ---------- playback ---------- */
  function buildEvents() {
    const ev = [];
    S.notes.forEach((n) => ev.push({ track: 'mel', midi: n.midi, start: n.start, dur: n.dur, vel: n.vel }));
    if (acc) {
      if (S.chordsOn) acc.chordNotes.forEach((n) => ev.push({ track: 'chd', midi: n.midi, start: n.start, dur: n.dur, vel: n.vel }));
      if (S.bassOn) acc.bassNotes.forEach((n) => ev.push({ track: 'bas', midi: n.midi, start: n.start, dur: n.dur, vel: n.vel }));
      if (S.clickPlay) for (let b = 0; b < acc.totalBeats; b++) ev.push({ track: 'clk', midi: 0, start: b, dur: 0.1, vel: 100, accent: b % 4 === 0 });
    }
    ev.sort((a, b) => a.start - b.start);
    return ev;
  }

  async function togglePlay() {
    if (playing) {
      stopPlay();
      return;
    }
    if (recording) return;
    if (!S.notes.length || !acc) {
      toast('Record a hum first, then press play.');
      return;
    }
    await A.ensure();
    A.session('playback');
    playing = A.play({
      events: buildEvents(),
      totalBeats: acc.totalBeats,
      tempo: S.tempo,
      loop: S.loop,
      vols: S.vols,
      instrument: S.instrument,
      onEnd: () => {
        playing = null;
        cancelAnimationFrame(rafPlay);
        $('playhead').style.display = 'none';
        updateButtons();
      },
    });
    updateButtons();
    tickPlayhead();
  }

  function stopPlay() {
    if (playing) playing.stop(false);
  }

  function tickPlayhead() {
    if (!playing) return;
    const b = playing.getBeat();
    const ph = $('playhead');
    ph.style.display = 'block';
    ph.style.transform = 'translateX(' + b * PXB + 'px)';
    const sc = $('rollScroll');
    const x = b * PXB;
    if (x > sc.scrollLeft + sc.clientWidth - KEYW - 50 || x < sc.scrollLeft) sc.scrollLeft = Math.max(0, x - 40);
    rafPlay = requestAnimationFrame(tickPlayhead);
  }

  /* ---------- export ---------- */
  const PROGRAMS = { piano: 0, epiano: 4, organ: 16, synth: 81 };

  function exportMidi(melodyOnly) {
    if (!S.notes.length) {
      toast('Nothing to export yet. Record a hum first.');
      return;
    }
    const tracks = [{ name: 'Melody', ch: 0, program: PROGRAMS[S.instrument] || 0, notes: S.notes }];
    if (!melodyOnly && acc) {
      if (S.chordsOn) tracks.push({ name: 'Chords', ch: 1, program: 4, notes: acc.chordNotes });
      if (S.bassOn) tracks.push({ name: 'Bass', ch: 2, program: 33, notes: acc.bassNotes });
    }
    const bytes = M.writeMidi(tracks, S.tempo, M.keySignature(S.tonic, S.mode), S.mode);
    download(new Blob([bytes], { type: 'audio/midi' }), slug() + (melodyOnly ? '-melody' : '') + '.mid');
    toast('MIDI file ready. Open it in your beat or music app.');
  }

  async function exportWav() {
    if (!S.notes.length || !acc) {
      toast('Nothing to export yet. Record a hum first.');
      return;
    }
    toast('Rendering audio...', 6000);
    try {
      const blob = await A.renderWav({ events: buildEvents(), totalBeats: acc.totalBeats, tempo: S.tempo, vols: S.vols, instrument: S.instrument });
      download(blob, slug() + '.wav');
      toast('Audio file ready.');
    } catch (e) {
      toast('Could not render audio on this browser. Try the MIDI file instead.', 5000);
    }
  }

  /* ---------- cloud ---------- */
  async function cloudSave() {
    if (!sb) {
      toast('Cloud saving is not available right now. Your work is still kept on this phone.', 4500);
      return;
    }
    if (!S.notes.length) {
      toast('Nothing to save yet.');
      return;
    }
    if (!S.projectId) S.projectId = uuid();
    if (!S.title.trim()) {
      S.title = 'My hum ' + new Date().toLocaleDateString();
      $('title').value = S.title;
    }
    toast('Saving...', 5000);
    const row = {
      id: S.projectId,
      device_id: deviceId,
      title: S.title.trim().slice(0, 60),
      musical_key: keyLabel(),
      tempo: S.tempo,
      instrument: S.instrument,
      accompaniment: {
        tonic: S.tonic, mode: S.mode, snap: S.snap, grid: S.grid, chordsOn: S.chordsOn, chordStyle: S.chordStyle,
        slotBeats: S.slotBeats, bassOn: S.bassOn, bassStyle: S.bassStyle, overrides: S.overrides, vols: S.vols,
      },
      updated_at: new Date().toISOString(),
    };
    let r = await sb.from('hk_projects').upsert(row);
    if (r.error) return toast('Save failed: ' + r.error.message, 6000);
    r = await sb.from('hk_notes').delete().eq('project_id', S.projectId);
    if (r.error) return toast('Save failed: ' + r.error.message, 6000);
    const rows = S.notes.map((n) => ({
      project_id: S.projectId,
      track: 'melody',
      midi_note: Math.round(n.midi),
      start_beat: n.start,
      duration_beats: Math.max(0.0625, n.dur),
      velocity: Math.max(1, Math.min(127, Math.round(n.vel || 90))),
    }));
    r = await sb.from('hk_notes').insert(rows);
    if (r.error) return toast('Save failed: ' + r.error.message, 6000);
    save();
    toast('Saved to your account.');
  }

  async function openProjects() {
    $('projModal').hidden = false;
    const list = $('projList');
    if (!sb) {
      list.innerHTML = '<p class="muted">Cloud saving is not available right now.</p>';
      return;
    }
    list.innerHTML = '<p class="muted">Loading...</p>';
    const r = await sb.from('hk_projects').select('id,title,musical_key,tempo,updated_at').order('updated_at', { ascending: false }).limit(50);
    if (r.error) {
      list.innerHTML = '<p class="muted">Could not load: ' + r.error.message + '</p>';
      return;
    }
    if (!r.data.length) {
      list.innerHTML = '<p class="muted">Nothing saved yet. Record a hum and tap Save to my account.</p>';
      return;
    }
    list.innerHTML = '';
    r.data.forEach((p) => {
      const d = document.createElement('div');
      d.className = 'proj';
      const info = document.createElement('div');
      info.className = 'info';
      const b = document.createElement('b');
      b.textContent = p.title;
      const sm = document.createElement('small');
      sm.textContent = p.musical_key + ' | ' + p.tempo + ' BPM | ' + new Date(p.updated_at).toLocaleDateString();
      info.appendChild(b);
      info.appendChild(sm);
      const open = document.createElement('button');
      open.textContent = 'Open';
      open.onclick = () => loadProject(p.id);
      const del = document.createElement('button');
      del.className = 'del';
      del.textContent = 'Delete';
      del.onclick = async () => {
        if (!confirm('Delete "' + p.title + '"?')) return;
        const x = await sb.from('hk_projects').delete().eq('id', p.id);
        if (x.error) return toast('Could not delete: ' + x.error.message);
        if (S.projectId === p.id) S.projectId = null;
        openProjects();
      };
      d.appendChild(info);
      d.appendChild(open);
      d.appendChild(del);
      list.appendChild(d);
    });
  }

  async function loadProject(id) {
    const p = await sb.from('hk_projects').select('*').eq('id', id).single();
    if (p.error) return toast('Could not open it: ' + p.error.message, 5000);
    const n = await sb.from('hk_notes').select('*').eq('project_id', id).order('start_beat', { ascending: true });
    if (n.error) return toast('Could not open it: ' + n.error.message, 5000);
    const a = p.data.accompaniment || {};
    stopPlay();
    S = Object.assign({}, DEF, {
      title: p.data.title,
      tempo: p.data.tempo,
      instrument: p.data.instrument === 'keyboard' ? 'piano' : p.data.instrument,
      projectId: id,
      tonic: a.tonic != null ? a.tonic : 0,
      mode: a.mode || 'major',
      autoKey: false,
      snap: a.snap !== false,
      grid: a.grid != null ? a.grid : 0.5,
      chordsOn: a.chordsOn !== false,
      chordStyle: a.chordStyle || 'pulse',
      slotBeats: a.slotBeats || 4,
      bassOn: a.bassOn !== false,
      bassStyle: a.bassStyle || 'fifth',
      overrides: a.overrides || {},
      vols: Object.assign({}, DEF.vols, a.vols || {}),
      edited: true,
    });
    S.notes = n.data.map((r) => ({ id: M.nid(), midi: r.midi_note, start: Number(r.start_beat), dur: Number(r.duration_beats), vel: r.velocity }));
    lastFrames = null;
    undo = [];
    sel = null;
    rebuildAcc();
    syncControls();
    renderAll();
    save();
    $('projModal').hidden = true;
    toast('Opened "' + S.title + '".');
    $('rollScroll').scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function newProject() {
    if (S.notes.length && !confirm('Start a new hum? Anything not saved to your account will be cleared.')) return;
    stopPlay();
    const keep = ['tempo', 'grid', 'snap', 'autoKey', 'countIn', 'hpClick', 'sens', 'minNote', 'autoTune', 'instrument', 'chordsOn', 'chordStyle', 'slotBeats', 'bassOn', 'bassStyle', 'vols', 'clickPlay'];
    const next = Object.assign({}, DEF);
    keep.forEach((k) => (next[k] = S[k]));
    S = next;
    S.notes = [];
    S.overrides = {};
    lastFrames = null;
    undo = [];
    sel = null;
    acc = null;
    syncControls();
    renderAll();
    save();
    toast('Fresh start. Tap the pink button when you are ready.');
  }

  /* ---------- wiring ---------- */
  function onChange(id, fn, evt) {
    const el = $(id);
    el.addEventListener(evt || 'change', () => fn(el));
  }

  function wire() {
    onChange('keyTonic', (el) => {
      S.tonic = +el.value;
      S.autoKey = false;
      $('autoKey').checked = false;
      settingsChanged(true);
    });
    onChange('keyMode', (el) => {
      S.mode = el.value;
      S.autoKey = false;
      $('autoKey').checked = false;
      settingsChanged(true);
    });
    onChange('autoKey', (el) => {
      S.autoKey = el.checked;
      settingsChanged(true);
    });
    onChange('snap', (el) => {
      S.snap = el.checked;
      settingsChanged(true);
    });
    onChange('tempo', (el) => {
      S.tempo = +el.value;
      $('tempoVal').textContent = S.tempo;
      $('heroTempo').textContent = S.tempo + ' BPM';
      save();
    }, 'input');
    onChange('grid', (el) => {
      S.grid = +el.value;
      settingsChanged(true);
    });
    onChange('countIn', (el) => {
      S.countIn = el.checked;
      save();
    });
    onChange('hpClick', (el) => {
      S.hpClick = el.checked;
      if (el.checked) toast('Only use the click with headphones, or it will leak into the mic.', 4500);
      save();
    });
    onChange('sens', (el) => {
      S.sens = +el.value / 1000;
      $('sensVal').textContent = el.value;
      save();
    }, 'input');
    onChange('minNote', (el) => {
      S.minNote = +el.value;
      $('minNoteVal').textContent = el.value;
      settingsChanged(true);
    });
    onChange('autoTune', (el) => {
      S.autoTune = el.checked;
      settingsChanged(true);
    });
    onChange('instrument', (el) => {
      S.instrument = el.value;
      save();
      preview(60);
    });
    onChange('chordsOn', (el) => {
      S.chordsOn = el.checked;
      renderChordStrip();
      save();
    });
    onChange('chordStyle', (el) => {
      S.chordStyle = el.value;
      settingsChanged(false);
    });
    onChange('slotBeats', (el) => {
      S.slotBeats = +el.value;
      S.overrides = {};
      settingsChanged(false);
    });
    onChange('bassOn', (el) => {
      S.bassOn = el.checked;
      save();
    });
    onChange('bassStyle', (el) => {
      S.bassStyle = el.value;
      settingsChanged(false);
    });
    [['volMel', 'mel'], ['volChd', 'chd'], ['volBas', 'bas']].forEach(([id, key]) => {
      onChange(id, (el) => {
        S.vols[key] = +el.value;
        if (playing) playing.setVol(key, S.vols[key]);
        save();
      }, 'input');
    });
    onChange('clickPlay', (el) => {
      S.clickPlay = el.checked;
      save();
    });
    onChange('title', (el) => {
      S.title = el.value;
      save();
    }, 'input');

    $('btnResuggest').onclick = () => {
      S.overrides = {};
      rebuildAcc();
      renderChordStrip();
      save();
      toast('Chords suggested again.');
    };
    $('btnReanalyze').onclick = () => {
      if (S.edited && !confirm('Re-analyzing replaces your edits. Continue?')) return;
      runAnalysis();
    };

    $('rollCanvas').addEventListener('click', onRollClick);
    $('eUp').onclick = () => movePitch(1);
    $('eDown').onclick = () => movePitch(-1);
    $('eLeft').onclick = () => moveTime(-1);
    $('eRight').onclick = () => moveTime(1);
    $('eShort').onclick = () => changeLen(-1);
    $('eLong').onclick = () => changeLen(1);
    $('eDel').onclick = deleteNote;

    $('btnRec').onclick = () => (recording ? stopRec() : startRec());
    $('btnStopRec').onclick = stopRec;
    $('btnPlay').onclick = togglePlay;
    $('btnLoop').onclick = () => {
      S.loop = !S.loop;
      updateButtons();
      save();
      toast(S.loop ? 'Loop on' : 'Loop off', 1500);
    };
    $('btnUndo').onclick = doUndo;
    $('btnExport').onclick = () => $('exportCard').scrollIntoView({ behavior: 'smooth', block: 'center' });

    $('btnSave').onclick = cloudSave;
    $('btnMidi').onclick = () => exportMidi(false);
    $('btnMidiMel').onclick = () => exportMidi(true);
    $('btnWav').onclick = exportWav;
    $('btnNew').onclick = newProject;
    $('btnProjects').onclick = openProjects;
    $('btnCloseProj').onclick = () => ($('projModal').hidden = true);
    $('projModal').addEventListener('click', (e) => {
      if (e.target === $('projModal')) $('projModal').hidden = true;
    });
    window.addEventListener('resize', () => {
      if (recording) drawLiveKeys(null);
    });
  }

  function init() {
    syncControls();
    wire();
    rebuildAcc();
    renderAll();
    if (!sb) $('cloudNote').textContent = 'Cloud saving is offline right now. Your work is still kept on this phone.';
    else $('cloudNote').textContent = 'Saved hums are tied to this phone and browser.';
    if (S.notes.length) toast('Welcome back. Your last hum is loaded.', 2500);
  }

  init();
})();

/* HumKeys: music theory, hum-to-notes, chord and bass suggestions, MIDI writer */
(function () {
  'use strict';
  const HK = (window.HK = window.HK || {});
  const M = (HK.music = {});

  const SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
  const SCALES = { major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10] };
  const MAJOR_SF = [0, -5, 2, -3, 4, -1, 6, 1, -4, 3, -2, 5];
  const ROMAN = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII'];
  const BLACK_PC = [1, 3, 6, 8, 10];
  let idCounter = 1;

  const mod12 = (x) => ((x % 12) + 12) % 12;
  M.mod12 = mod12;
  M.BLACK_PC = BLACK_PC;
  M.nid = () => 'n' + idCounter++;
  M.keySignature = (tonic, mode) => MAJOR_SF[mode === 'minor' ? (tonic + 3) % 12 : tonic];
  M.useFlats = (tonic, mode) => M.keySignature(tonic, mode) < 0;
  M.pcName = (pc, flats) => (flats ? FLAT : SHARP)[mod12(pc)];
  M.noteName = (midi, flats) => M.pcName(midi, flats) + (Math.floor(midi / 12) - 1);
  M.mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);
  M.scalePcs = (tonic, mode) => SCALES[mode].map((i) => (tonic + i) % 12);
  M.inScale = (midi, tonic, mode) => M.scalePcs(tonic, mode).includes(mod12(midi));

  M.snapToScale = function (midiFloat, tonic, mode) {
    const pcs = M.scalePcs(tonic, mode);
    const base = Math.round(midiFloat);
    let best = base;
    let bd = 1e9;
    for (let m = base - 2; m <= base + 2; m++) {
      if (!pcs.includes(mod12(m))) continue;
      const d = Math.abs(m - midiFloat);
      if (d < bd) {
        bd = d;
        best = m;
      }
    }
    return best;
  };

  M.stepInScale = function (midi, dir, tonic, mode) {
    let m = midi + dir;
    for (let i = 0; i < 12; i++) {
      if (M.inScale(m, tonic, mode)) return m;
      m += dir;
    }
    return midi + dir;
  };

  /* ---------- key detection (Krumhansl-Schmuckler) ---------- */
  const KS_MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const KS_MIN = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

  function detectKey(hist) {
    let best = null;
    for (let t = 0; t < 12; t++) {
      for (const mode of ['major', 'minor']) {
        const prof = mode === 'major' ? KS_MAJ : KS_MIN;
        let mx = 0;
        let my = 0;
        for (let i = 0; i < 12; i++) {
          mx += hist[(t + i) % 12];
          my += prof[i];
        }
        mx /= 12;
        my /= 12;
        let num = 0;
        let dx = 0;
        let dy = 0;
        for (let i = 0; i < 12; i++) {
          const a = hist[(t + i) % 12] - mx;
          const b = prof[i] - my;
          num += a * b;
          dx += a * a;
          dy += b * b;
        }
        const r = dx && dy ? num / Math.sqrt(dx * dy) : -1;
        if (!best || r > best.r) best = { tonic: t, mode, r };
      }
    }
    return best;
  }
  M.detectKey = detectKey;

  /* ---------- hum frames to notes ---------- */
  function medianSmooth(frames, win) {
    const h = Math.floor(win / 2);
    return frames.map((fr, i) => {
      if (fr.f == null) return { t: fr.t, f: null, r: fr.r };
      const vals = [];
      for (let j = Math.max(0, i - h); j <= Math.min(frames.length - 1, i + h); j++) {
        if (frames[j].f != null && Math.abs(frames[j].f - fr.f) < 7) vals.push(frames[j].f);
      }
      vals.sort((a, b) => a - b);
      return { t: fr.t, f: vals[Math.floor(vals.length / 2)], r: fr.r };
    });
  }

  function tuningOffset(frames) {
    let sx = 0;
    let sy = 0;
    let n = 0;
    for (const fr of frames) {
      if (fr.f == null) continue;
      const a = (fr.f - Math.round(fr.f)) * 2 * Math.PI;
      sx += Math.cos(a);
      sy += Math.sin(a);
      n++;
    }
    return n ? Math.atan2(sy, sx) / (2 * Math.PI) : 0;
  }

  function runsFromFrames(frames, mapFn, frameDur) {
    const runs = [];
    for (const fr of frames) {
      const n = fr.f == null ? null : mapFn(fr.f);
      const last = runs[runs.length - 1];
      if (last && last.n === n) last.e = fr.t + frameDur;
      else runs.push({ n, s: fr.t, e: fr.t + frameDur });
    }
    return runs;
  }

  function mergeSame(runs) {
    const out = [];
    for (const r of runs) {
      const last = out[out.length - 1];
      if (last && last.n === r.n) last.e = r.e;
      else out.push({ n: r.n, s: r.s, e: r.e });
    }
    return out;
  }

  function cleanRuns(runs, minNote, maxGap) {
    runs = mergeSame(runs);
    for (let guard = 0; guard < 500; guard++) {
      let changed = false;
      for (let i = 1; i < runs.length - 1; i++) {
        const r = runs[i];
        if (r.n == null && r.e - r.s <= maxGap && runs[i - 1].n != null && runs[i - 1].n === runs[i + 1].n) {
          r.n = runs[i - 1].n;
          changed = true;
        }
      }
      if (changed) {
        runs = mergeSame(runs);
        continue;
      }
      for (let i = 0; i < runs.length; i++) {
        const r = runs[i];
        if (r.n == null || r.e - r.s >= minNote) continue;
        const prev = runs[i - 1];
        const next = runs[i + 1];
        const pOk = prev && prev.n != null;
        const nOk = next && next.n != null;
        let target = null;
        if (pOk && nOk) target = Math.abs(prev.n - r.n) <= Math.abs(next.n - r.n) ? prev : next;
        else if (pOk) target = prev;
        else if (nOk) target = next;
        r.n = target && Math.abs(target.n - r.n) <= 3 ? target.n : null;
        changed = true;
        break;
      }
      if (!changed) break;
      runs = mergeSame(runs);
    }
    return runs;
  }

  M.analyze = function (frames, opts) {
    const o = Object.assign(
      { minNote: 0.09, maxGap: 0.12, snap: true, autoKey: true, tonic: 0, mode: 'major', tempo: 90, grid: 0.5, autoTune: true },
      opts || {}
    );
    const frameDur = frames.length > 1 ? (frames[frames.length - 1].t - frames[0].t) / (frames.length - 1) : 0.024;
    const sm = medianSmooth(frames, 5);
    const off = o.autoTune ? tuningOffset(sm) : 0;
    const tuned = sm.map((f) => (f.f == null ? f : { t: f.t, f: f.f - off, r: f.r }));

    let tonic = o.tonic;
    let mode = o.mode;
    let detected = null;
    if (o.autoKey) {
      const chroma = cleanRuns(runsFromFrames(tuned, (x) => Math.round(x), frameDur), o.minNote, o.maxGap);
      const hist = new Array(12).fill(0);
      chroma.forEach((r) => {
        if (r.n != null) hist[mod12(r.n)] += r.e - r.s;
      });
      if (hist.some((v) => v > 0)) {
        detected = detectKey(hist);
        tonic = detected.tonic;
        mode = detected.mode;
      }
    }

    const mapFn = o.snap ? (x) => M.snapToScale(x, tonic, mode) : (x) => Math.round(x);
    const runs = cleanRuns(runsFromFrames(tuned, mapFn, frameDur), o.minNote, o.maxGap);
    const bps = o.tempo / 60;
    const step = o.grid > 0 ? o.grid : 0.0625;
    let notes = [];
    runs.forEach((r) => {
      if (r.n == null) return;
      let sum = 0;
      let cnt = 0;
      for (const f of tuned) {
        if (f.t >= r.s && f.t < r.e && f.f != null) {
          sum += f.r;
          cnt++;
        }
      }
      const avg = cnt ? sum / cnt : 0.05;
      let s = r.s * bps;
      let e = r.e * bps;
      s = Math.round(s / step) * step;
      e = Math.round(e / step) * step;
      if (e <= s) e = s + step;
      notes.push({ midi: r.n, start: s, dur: e - s, vel: Math.round(Math.min(110, Math.max(62, 52 + avg * 500))) });
    });
    notes.sort((a, b) => a.start - b.start);
    const cleaned = [];
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      const nx = notes[i + 1];
      if (nx) {
        if (nx.start - n.start < step - 1e-9) continue;
        if (n.start + n.dur > nx.start) n.dur = nx.start - n.start;
      }
      cleaned.push(n);
    }
    notes = cleaned;
    if (notes.length) {
      const shift = Math.floor(notes[0].start / 4) * 4;
      if (shift > 0) notes.forEach((n) => (n.start -= shift));
    }
    notes.forEach((n) => (n.id = M.nid()));
    return { notes, tonic, mode, detected, offsetCents: Math.round(off * 100) };
  };

  /* ---------- chords ---------- */
  const PRIORS = {
    major: [0.5, 0.15, 0.05, 0.35, 0.4, 0.3, -0.3],
    minor: [0.5, -0.3, 0.25, 0.35, 0.2, 0.3, 0.25, 0.4],
  };
  const TR = {
    '4>0': 0.6, '4>5': 0.25, '3>4': 0.35, '1>4': 0.4, '3>0': 0.2, '0>3': 0.25,
    '0>4': 0.2, '0>5': 0.2, '5>3': 0.3, '5>1': 0.2, '2>5': 0.25, '6>0': 0.3, '5>4': 0.15, '3>5': 0.1,
  };

  function diatonicChords(tonic, mode) {
    const sc = SCALES[mode];
    const flats = M.useFlats(tonic, mode);
    const out = [];
    const mk = (root, third, fifth, deg) => {
      const i3 = mod12(third - root);
      const i5 = mod12(fifth - root);
      const q = i3 === 3 && i5 === 7 ? 'min' : i3 === 4 && i5 === 7 ? 'maj' : i3 === 3 && i5 === 6 ? 'dim' : 'aug';
      const name = M.pcName(root, flats) + (q === 'min' ? 'm' : q === 'dim' ? 'dim' : q === 'aug' ? 'aug' : '');
      let rn = ROMAN[deg];
      if (q === 'min' || q === 'dim') rn = rn.toLowerCase();
      if (q === 'dim') rn += '°';
      if (q === 'aug') rn += '+';
      return { root, third, fifth, i3, i5, q, name, roman: rn, deg };
    };
    for (let d = 0; d < 7; d++) {
      out.push(mk((tonic + sc[d]) % 12, (tonic + sc[(d + 2) % 7]) % 12, (tonic + sc[(d + 4) % 7]) % 12, d));
    }
    if (mode === 'minor') out.push(mk((tonic + 7) % 12, (tonic + 11) % 12, (tonic + 2) % 12, 4));
    return out;
  }
  M.diatonicChords = diatonicChords;

  function trans(a, b) {
    if (a.root === b.root && a.q === b.q) return -0.15;
    return TR[a.deg + '>' + b.deg] || 0;
  }

  function voiceChord(ch, prevAvg) {
    const r = 48 + ch.root;
    const t = r + ch.i3;
    const f = r + ch.i5;
    const base = [
      [r, t, f],
      [t, f, r + 12],
      [f, r + 12, t + 12],
    ];
    const cands = [];
    base.forEach((v) => {
      cands.push(v);
      cands.push(v.map((x) => x + 12));
    });
    const target = prevAvg == null ? 60 : (prevAvg + 60) / 2;
    let best = cands[0];
    let bd = 1e9;
    cands.forEach((v) => {
      const avg = (v[0] + v[1] + v[2]) / 3;
      const d = Math.abs(avg - target);
      if (d < bd) {
        bd = d;
        best = v;
      }
    });
    return { midis: best, avg: (best[0] + best[1] + best[2]) / 3 };
  }
  M.voiceChord = voiceChord;

  function chordPattern(style, v, s0, L) {
    const out = [];
    if (style === 'pad') {
      v.forEach((m) => out.push({ midi: m, start: s0, dur: L * 0.97, vel: 60 }));
    } else if (style === 'pulse') {
      for (let b = 0; b < L; b++) v.forEach((m) => out.push({ midi: m, start: s0 + b, dur: 0.85, vel: b === 0 ? 66 : 54 }));
    } else if (style === 'arp') {
      const seq = [0, 1, 2, 1];
      for (let k = 0; k < L * 2; k++) out.push({ midi: v[seq[k % 4]], start: s0 + k * 0.5, dur: 0.55, vel: k % 2 === 0 ? 64 : 54 });
    } else if (style === 'offbeat') {
      for (let b = 0; b < L; b++) v.forEach((m) => out.push({ midi: m, start: s0 + b + 0.5, dur: 0.4, vel: 58 }));
    }
    return out;
  }

  function bassPattern(style, ch, s0, L) {
    const root = 36 + ch.root;
    const fifth = root + ch.i5;
    const out = [];
    const add = (off, midi, dur, vel) => {
      if (off < L - 1e-9) out.push({ midi, start: s0 + off, dur: Math.min(dur, L - off), vel });
    };
    if (style === 'long') {
      add(0, root, L * 0.95, 88);
    } else if (style === 'fifth') {
      for (let off = 0, k = 0; off < L; off += 2, k++) add(off, k % 2 === 0 ? root : fifth, 1.9, k === 0 ? 92 : 80);
    } else if (style === 'groove') {
      add(0, root, 0.9, 94);
      add(1.5, root, 0.45, 76);
      add(2, fifth, 0.9, 86);
      add(3.5, root + 12, 0.4, 72);
    } else if (style === 'eighths') {
      for (let k = 0; k < L * 2; k++) add(k * 0.5, root, 0.45, k % 2 === 0 ? 90 : 72);
    }
    return out;
  }

  M.buildAccompaniment = function (notes, o) {
    if (!notes || !notes.length) return null;
    const L = o.slotBeats || 4;
    let maxEnd = 0;
    notes.forEach((n) => (maxEnd = Math.max(maxEnd, n.start + n.dur)));
    const totalBeats = Math.max(4, Math.ceil(maxEnd / 4) * 4);
    const chords = diatonicChords(o.tonic, o.mode);
    const prior = PRIORS[o.mode];
    const nSlots = Math.ceil(totalBeats / L);
    const m = chords.length;
    const local = [];
    for (let i = 0; i < nSlots; i++) {
      const s0 = i * L;
      const s1 = s0 + L;
      const row = [];
      for (let c = 0; c < m; c++) {
        const ch = chords[c];
        let sc = 0;
        let w = 0;
        for (const n of notes) {
          const ov = Math.min(n.start + n.dur, s1) - Math.max(n.start, s0);
          if (ov <= 0) continue;
          const pc = mod12(n.midi);
          let wt = ov;
          if (n.start >= s0 - 1e-6 && n.start < s0 + 0.5) wt *= 1.4;
          w += wt;
          sc += wt * (pc === ch.root ? 1.0 : pc === ch.third ? 0.9 : pc === ch.fifth ? 0.8 : -0.55);
        }
        row.push((w > 0 ? sc / L : 0) + prior[c]);
      }
      const ov = o.overrides && o.overrides[i];
      if (ov != null && ov < m) for (let c = 0; c < m; c++) row[c] = c === ov ? 5 : -50;
      local.push(row);
    }
    let dp = local[0].map((v, c) => v + (chords[c].deg === 0 ? 0.5 : 0));
    const back = [];
    for (let i = 1; i < nSlots; i++) {
      const nd = new Array(m);
      const bk = new Array(m);
      for (let c = 0; c < m; c++) {
        let best = -1e9;
        let bi = 0;
        for (let p = 0; p < m; p++) {
          const v = dp[p] + trans(chords[p], chords[c]);
          if (v > best) {
            best = v;
            bi = p;
          }
        }
        nd[c] = best + local[i][c];
        bk[c] = bi;
      }
      dp = nd;
      back.push(bk);
    }
    let bestC = 0;
    let bv = -1e9;
    for (let c = 0; c < m; c++) {
      const v = dp[c] + (chords[c].deg === 0 ? 0.5 : 0);
      if (v > bv) {
        bv = v;
        bestC = c;
      }
    }
    const path = new Array(nSlots);
    path[nSlots - 1] = bestC;
    for (let i = nSlots - 1; i >= 1; i--) path[i - 1] = back[i - 1][path[i]];

    const slots = [];
    const chordNotes = [];
    const bassNotes = [];
    let prevAvg = null;
    for (let i = 0; i < nSlots; i++) {
      const ch = chords[path[i]];
      const rank = local[i].map((v, c) => c).sort((a, b) => local[i][b] - local[i][a]);
      slots.push({ start: i * L, len: L, idx: path[i], rank });
      const v = voiceChord(ch, prevAvg);
      prevAvg = v.avg;
      chordPattern(o.chordStyle || 'pulse', v.midis, i * L, L).forEach((n) => chordNotes.push(n));
      bassPattern(o.bassStyle || 'fifth', ch, i * L, L).forEach((n) => bassNotes.push(n));
    }
    return { totalBeats, slots, chords, chordNotes, bassNotes };
  };

  /* ---------- MIDI file writer ---------- */
  M.writeMidi = function (tracks, tempo, sf, mode) {
    const PPQ = 480;
    const u16 = (v) => [(v >> 8) & 255, v & 255];
    const u32 = (v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
    const vlq = (v) => {
      v = Math.max(0, Math.round(v));
      const b = [v & 127];
      v >>= 7;
      while (v > 0) {
        b.unshift((v & 127) | 128);
        v >>= 7;
      }
      return b;
    };
    const text = (s) => Array.from(s).map((c) => c.charCodeAt(0) & 127);
    const chunk = (type, data) => text(type).concat(u32(data.length), data);
    const meta = (type, data) => [0xff, type].concat(vlq(data.length), data);

    function trackData(events) {
      events.sort((a, b) => a.tick - b.tick || a.ord - b.ord);
      const d = [];
      let last = 0;
      events.forEach((e) => {
        vlq(e.tick - last).forEach((x) => d.push(x));
        e.bytes.forEach((x) => d.push(x));
        last = e.tick;
      });
      return d;
    }

    let maxTick = 0;
    const body = tracks.map((t) => {
      const ev = [{ tick: 0, ord: 0, bytes: meta(0x03, text(t.name)) }, { tick: 0, ord: 1, bytes: [0xc0 | t.ch, t.program] }];
      t.notes.forEach((n) => {
        const on = Math.round(n.start * PPQ);
        const off = Math.max(on + 1, Math.round((n.start + n.dur) * PPQ));
        const vel = Math.max(1, Math.min(127, Math.round(n.vel || 90)));
        ev.push({ tick: on, ord: 2, bytes: [0x90 | t.ch, n.midi, vel] });
        ev.push({ tick: off, ord: 1, bytes: [0x80 | t.ch, n.midi, 0] });
        maxTick = Math.max(maxTick, off);
      });
      const end = ev.reduce((a, e) => Math.max(a, e.tick), 0);
      ev.push({ tick: end, ord: 9, bytes: meta(0x2f, []) });
      return chunk('MTrk', trackData(ev));
    });

    const mpq = Math.round(60000000 / tempo);
    const metaEv = [
      { tick: 0, ord: 0, bytes: meta(0x03, text('HumKeys')) },
      { tick: 0, ord: 1, bytes: meta(0x51, [(mpq >> 16) & 255, (mpq >> 8) & 255, mpq & 255]) },
      { tick: 0, ord: 2, bytes: meta(0x58, [4, 2, 24, 8]) },
      { tick: 0, ord: 3, bytes: meta(0x59, [sf & 255, mode === 'minor' ? 1 : 0]) },
      { tick: maxTick, ord: 9, bytes: meta(0x2f, []) },
    ];
    const header = chunk('MThd', u16(1).concat(u16(tracks.length + 1), u16(PPQ)));
    const all = header.concat(chunk('MTrk', trackData(metaEv)));
    const bytes = new Uint8Array(all.length + body.reduce((a, b) => a + b.length, 0));
    bytes.set(all, 0);
    let pos = all.length;
    body.forEach((b) => {
      bytes.set(b, pos);
      pos += b.length;
    });
    return bytes;
  };
})();

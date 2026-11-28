/* HumKeys audio: mic pitch detection (YIN), keyboard/bass synths, playback scheduler, WAV render */
(function () {
  'use strict';
  const HK = (window.HK = window.HK || {});
  const audio = (HK.audio = { ctx: null });
  const mic = (HK.mic = { active: false });
  const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);

  /* ---------- pitch detection ---------- */
  const yinD = new Float32Array(2048);
  const yinC = new Float32Array(2048);
  function yin(buf, sr, minF, maxF, thresh) {
    const W = 1024;
    const maxTau = Math.min(Math.floor(sr / minF), buf.length - W - 1, 2047);
    const minTau = Math.max(2, Math.floor(sr / maxF));
    if (maxTau <= minTau + 2) return null;
    for (let tau = 1; tau <= maxTau; tau++) {
      let s = 0;
      for (let i = 0; i < W; i++) {
        const x = buf[i] - buf[i + tau];
        s += x * x;
      }
      yinD[tau] = s;
    }
    let run = 0;
    yinC[0] = 1;
    for (let tau = 1; tau <= maxTau; tau++) {
      run += yinD[tau];
      yinC[tau] = run > 0 ? (yinD[tau] * tau) / run : 1;
    }
    let tau = minTau;
    let found = -1;
    while (tau <= maxTau) {
      if (yinC[tau] < thresh) {
        while (tau + 1 <= maxTau && yinC[tau + 1] < yinC[tau]) tau++;
        found = tau;
        break;
      }
      tau++;
    }
    if (found < 0) return null;
    let better = found;
    if (found > 1 && found < maxTau) {
      const s0 = yinC[found - 1];
      const s1 = yinC[found];
      const s2 = yinC[found + 1];
      const den = 2 * (s0 - 2 * s1 + s2);
      if (den !== 0) better = found + (s0 - s2) / den;
    }
    return { f: sr / better, p: 1 - yinC[found] };
  }
  HK.yin = yin;

  /* ---------- audio graph ---------- */
  function makeImpulse(ctx, secs, decay) {
    const len = Math.floor(ctx.sampleRate * secs);
    const buf = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let c = 0; c < 2; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
    }
    return buf;
  }

  function buildChain(ctx) {
    const input = ctx.createGain();
    input.gain.value = 0.9;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.knee.value = 18;
    comp.ratio.value = 4;
    comp.attack.value = 0.006;
    comp.release.value = 0.2;
    const conv = ctx.createConvolver();
    conv.buffer = makeImpulse(ctx, 1.5, 3);
    const wet = ctx.createGain();
    wet.gain.value = 0.2;
    input.connect(comp);
    input.connect(conv);
    conv.connect(wet);
    wet.connect(comp);
    comp.connect(ctx.destination);
    return { input };
  }

  let chain = null;
  let silentEl = null;

  function makeSilentUrl() {
    const n = 800;
    const b = new ArrayBuffer(44 + n * 2);
    const v = new DataView(b);
    const w = (o, s) => {
      for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
    };
    w(0, 'RIFF');
    v.setUint32(4, 36 + n * 2, true);
    w(8, 'WAVEfmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, 8000, true);
    v.setUint32(28, 16000, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    w(36, 'data');
    v.setUint32(40, n * 2, true);
    return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
  }

  audio.silentPlay = function (on) {
    try {
      if (on) {
        if (!silentEl) {
          silentEl = new Audio(makeSilentUrl());
          silentEl.loop = true;
        }
        silentEl.play().catch(() => {});
      } else if (silentEl) {
        silentEl.pause();
      }
    } catch (e) {}
  };

  audio.session = function (type) {
    try {
      if (navigator.audioSession) navigator.audioSession.type = type;
    } catch (e) {}
  };

  audio.ensure = async function () {
    if (!audio.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      audio.ctx = new AC({ latencyHint: 'interactive' });
      chain = buildChain(audio.ctx);
    }
    if (audio.ctx.state !== 'running') {
      try {
        await audio.ctx.resume();
      } catch (e) {}
    }
    return audio.ctx;
  };

  /* ---------- voices ---------- */
  function env(g, t, peak, dur, tau, attack, rel) {
    const end = Math.max(t + attack + 0.01, t + dur);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(peak, 0.0002), t + attack);
    const sus = Math.max(peak * Math.exp(-(end - t - attack) / tau), 0.0002);
    g.gain.exponentialRampToValueAtTime(sus, end);
    g.gain.exponentialRampToValueAtTime(0.0001, end + rel);
    return end + rel + 0.02;
  }

  function osc(ctx, type, freq, t, stop, dest, gain, detune) {
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    if (detune) o.detune.value = detune;
    const g = ctx.createGain();
    g.gain.value = gain;
    o.connect(g);
    g.connect(dest);
    o.start(t);
    o.stop(stop);
  }

  function voice(ctx, out, kind, midi, when, dur, vel) {
    const f = mtof(midi);
    const v = Math.pow(Math.max(1, vel || 90) / 127, 1.2);
    const g = ctx.createGain();
    if (kind === 'click') {
      const o = ctx.createOscillator();
      o.type = 'square';
      o.frequency.value = vel > 110 ? 1600 : 1100;
      g.gain.setValueAtTime(0.18, when);
      g.gain.exponentialRampToValueAtTime(0.0001, when + 0.04);
      o.connect(g);
      g.connect(out);
      o.start(when);
      o.stop(when + 0.06);
      return;
    }
    if (kind === 'piano') {
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = Math.min(9000, 1200 + f * 6);
      g.connect(lp);
      lp.connect(out);
      const stop = env(g, when, 0.3 * v, dur, 1.1, 0.006, 0.22);
      osc(ctx, 'triangle', f, when, stop, g, 1);
      osc(ctx, 'sine', f * 2, when, stop, g, 0.35);
      osc(ctx, 'sine', f * 3, when, stop, g, 0.12);
    } else if (kind === 'epiano') {
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 5200;
      g.connect(lp);
      lp.connect(out);
      const stop = env(g, when, 0.26 * v, dur, 1.6, 0.008, 0.25);
      osc(ctx, 'sine', f, when, stop, g, 1);
      osc(ctx, 'sine', f, when, stop, g, 0.6, 7);
      osc(ctx, 'sine', f * 2, when, stop, g, 0.2);
    } else if (kind === 'organ') {
      g.connect(out);
      const stop = env(g, when, 0.16 * v, dur, 200, 0.02, 0.09);
      [1, 2, 3, 4, 6].forEach((h, i) => osc(ctx, 'sine', f * h, when, stop, g, [1, 0.6, 0.35, 0.25, 0.15][i] / 2));
    } else if (kind === 'synth') {
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 2400;
      lp.Q.value = 2;
      g.connect(lp);
      lp.connect(out);
      const stop = env(g, when, 0.15 * v, dur, 2.5, 0.012, 0.16);
      osc(ctx, 'sawtooth', f, when, stop, g, 0.7, -8);
      osc(ctx, 'sawtooth', f, when, stop, g, 0.7, 8);
    } else if (kind === 'bass') {
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(900, when);
      lp.frequency.exponentialRampToValueAtTime(320, when + 0.25);
      g.connect(lp);
      lp.connect(out);
      const stop = env(g, when, 0.5 * v, dur, 0.8, 0.005, 0.09);
      osc(ctx, 'sawtooth', f, when, stop, g, 0.6);
      osc(ctx, 'sine', f, when, stop, g, 0.9);
    }
  }
  audio.voice = voice;

  function kindFor(track, instrument) {
    if (track === 'mel') return instrument;
    if (track === 'chd') return instrument === 'epiano' ? 'piano' : 'epiano';
    if (track === 'bas') return 'bass';
    return 'click';
  }

  function makeBuses(ctx, dest, vols) {
    const mk = (v) => {
      const g = ctx.createGain();
      g.gain.value = v;
      g.connect(dest);
      return g;
    };
    return { mel: mk(vols.mel), chd: mk(vols.chd), bas: mk(vols.bas), clk: mk(0.5) };
  }

  audio.preview = function (midi, instrument) {
    if (!audio.ctx) return;
    const ctx = audio.ctx;
    const g = ctx.createGain();
    g.connect(chain.input);
    voice(ctx, g, instrument || 'piano', midi, ctx.currentTime + 0.01, 0.45, 90);
  };

  audio.previewChord = function (midis) {
    if (!audio.ctx) return;
    const ctx = audio.ctx;
    const g = ctx.createGain();
    g.gain.value = 0.7;
    g.connect(chain.input);
    midis.forEach((m) => voice(ctx, g, 'epiano', m, ctx.currentTime + 0.01, 0.9, 80));
  };

  audio.click = function (when, accent) {
    const ctx = audio.ctx;
    const g = ctx.createGain();
    g.gain.value = 0.6;
    g.connect(ctx.destination);
    voice(ctx, g, 'click', 0, when, 0.05, accent ? 120 : 90);
  };

  /* ---------- playback scheduler ---------- */
  audio.play = function (o) {
    const ctx = audio.ctx;
    const spb = 60 / o.tempo;
    const total = o.totalBeats * spb;
    const session = ctx.createGain();
    session.connect(chain.input);
    const buses = makeBuses(ctx, session, o.vols);
    const events = o.events;
    const t0 = ctx.currentTime + 0.12;
    let idx = 0;
    let iter = 0;
    let stopped = false;
    audio.silentPlay(true);

    function pump() {
      if (stopped) return;
      const horizon = ctx.currentTime + 0.8;
      while (events.length) {
        if (idx >= events.length) {
          if (o.loop) {
            idx = 0;
            iter++;
          } else break;
        }
        const ev = events[idx];
        const when = t0 + iter * total + ev.start * spb;
        if (when > horizon) break;
        voice(ctx, buses[ev.track], kindFor(ev.track, o.instrument), ev.midi, Math.max(when, ctx.currentTime), ev.dur * spb, ev.track === 'clk' ? (ev.accent ? 120 : 90) : ev.vel);
        idx++;
      }
      if (!o.loop && ctx.currentTime > t0 + total + 1.3) handle.stop(true);
    }
    const timer = setInterval(pump, 90);
    pump();

    const handle = {
      getBeat() {
        const b = (ctx.currentTime - t0) / spb;
        if (b < 0) return 0;
        return o.loop ? b % o.totalBeats : Math.min(b, o.totalBeats);
      },
      setVol(track, v) {
        if (buses[track]) buses[track].gain.value = v;
      },
      stop(natural) {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
        try {
          session.gain.setTargetAtTime(0, ctx.currentTime, 0.02);
          setTimeout(() => session.disconnect(), 300);
        } catch (e) {}
        audio.silentPlay(false);
        if (o.onEnd) o.onEnd(!!natural);
      },
    };
    return handle;
  };

  /* ---------- WAV render ---------- */
  function wavBlob(buf) {
    const nCh = buf.numberOfChannels;
    const len = buf.length;
    const out = new ArrayBuffer(44 + len * nCh * 2);
    const v = new DataView(out);
    const w = (o, s) => {
      for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
    };
    w(0, 'RIFF');
    v.setUint32(4, 36 + len * nCh * 2, true);
    w(8, 'WAVEfmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, nCh, true);
    v.setUint32(24, buf.sampleRate, true);
    v.setUint32(28, buf.sampleRate * nCh * 2, true);
    v.setUint16(32, nCh * 2, true);
    v.setUint16(34, 16, true);
    w(36, 'data');
    v.setUint32(40, len * nCh * 2, true);
    const chans = [];
    for (let c = 0; c < nCh; c++) chans.push(buf.getChannelData(c));
    let p = 44;
    for (let i = 0; i < len; i++) {
      for (let c = 0; c < nCh; c++) {
        const s = Math.max(-1, Math.min(1, chans[c][i]));
        v.setInt16(p, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        p += 2;
      }
    }
    return new Blob([out], { type: 'audio/wav' });
  }

  audio.renderWav = async function (o) {
    const sr = 44100;
    const spb = 60 / o.tempo;
    const secs = o.totalBeats * spb + 2.5;
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const oc = new OAC(2, Math.ceil(sr * secs), sr);
    const ch = buildChain(oc);
    const buses = makeBuses(oc, ch.input, o.vols);
    o.events.forEach((ev) => {
      if (ev.track === 'clk') return;
      voice(oc, buses[ev.track], kindFor(ev.track, o.instrument), ev.midi, ev.start * spb + 0.05, ev.dur * spb, ev.vel);
    });
    const buf = await oc.startRendering();
    return wavBlob(buf);
  };

  /* ---------- microphone ---------- */
  mic.start = async function (opts) {
    const ctx = await audio.ensure();
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
    const src = ctx.createMediaStreamSource(stream);
    const an = ctx.createAnalyser();
    an.fftSize = 2048;
    an.smoothingTimeConstant = 0;
    src.connect(an);
    const mute = ctx.createGain();
    mute.gain.value = 0;
    an.connect(mute);
    mute.connect(ctx.destination);
    const buf = new Float32Array(an.fftSize);
    mic.stream = stream;
    mic.src = src;
    mic.an = an;
    mic.mute = mute;
    mic.active = true;
    mic.timer = setInterval(() => {
      an.getFloatTimeDomainData(buf);
      const t = ctx.currentTime;
      let s = 0;
      for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
      const rms = Math.sqrt(s / buf.length);
      let midi = null;
      let hz = 0;
      if (rms > opts.gate) {
        const p = yin(buf, ctx.sampleRate, 70, 1000, 0.18);
        if (p) {
          hz = p.f;
          midi = 69 + 12 * Math.log2(hz / 440);
        }
      }
      opts.onFrame({ t, f: midi, r: rms, hz });
    }, 24);
  };

  mic.stop = function () {
    clearInterval(mic.timer);
    try {
      if (mic.stream) mic.stream.getTracks().forEach((t) => t.stop());
      if (mic.src) mic.src.disconnect();
      if (mic.an) mic.an.disconnect();
      if (mic.mute) mic.mute.disconnect();
    } catch (e) {}
    mic.active = false;
  };
})();

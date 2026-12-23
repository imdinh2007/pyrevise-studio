/* 16-bit Web Audio API Synthesizer for PyRevise Studio Pixel RPG Mode */

export class RpgAudio {
  constructor() {
    this.ctx = null;
    this.sfxEnabled = true;
    this.bgmEnabled = false;
    this.bgmTrack = null;
    this.bgmTimer = null;
    this.bgmStep = 0;
    this.lastStepAt = 0;
  }

  ensureContext() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      this.ctx = new AC();
    }
    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  setPrefs(sfx, bgm) {
    this.sfxEnabled = Boolean(sfx);
    const prevBgm = this.bgmEnabled;
    this.bgmEnabled = Boolean(bgm);
    if (!this.bgmEnabled) {
      this.stopBgm();
    } else if (!prevBgm && this.bgmTrack) {
      this.startBgm(this.bgmTrack);
    }
  }

  tone(freq, dur, type = "square", vol = 0.06, delay = 0, slideTo = null) {
    if (!this.sfxEnabled) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (slideTo !== null) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(40, slideTo), now + dur);
    }
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(vol, now + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + dur + 0.015);
  }

  playStep() {
    const now = performance.now();
    if (now - this.lastStepAt < 130) return;
    this.lastStepAt = now;
    this.tone(130 + Math.random() * 25, 0.04, "triangle", 0.035, 0, 80);
  }

  playBlip() {
    this.tone(587, 0.055, "square", 0.038);
  }

  playConfirm() {
    this.tone(523, 0.06, "square", 0.045, 0);
    this.tone(784, 0.09, "square", 0.045, 0.055);
  }

  playAttack() {
    this.tone(420, 0.08, "sawtooth", 0.065, 0, 140);
    this.tone(660, 0.09, "square", 0.05, 0.05, 260);
  }

  playCrit() {
    this.tone(587, 0.07, "square", 0.075, 0, 880);
    this.tone(880, 0.09, "sawtooth", 0.07, 0.06, 1320);
    this.tone(1174, 0.14, "square", 0.065, 0.12);
  }

  playDamage() {
    this.tone(210, 0.12, "sawtooth", 0.08, 0, 72);
    this.tone(140, 0.15, "square", 0.06, 0.06, 55);
  }

  playHeal() {
    const notes = [523, 659, 784, 1046];
    notes.forEach((n, i) => this.tone(n, 0.13, "triangle", 0.07, i * 0.065));
  }

  playChest() {
    const notes = [523, 659, 784, 988, 1318];
    notes.forEach((n, i) => this.tone(n, 0.12, "square", 0.055, i * 0.07));
  }

  playVictory() {
    const notes = [523, 659, 784, 659, 784, 1046];
    const times = [0, 0.08, 0.16, 0.28, 0.36, 0.44];
    notes.forEach((n, i) => this.tone(n, i === notes.length - 1 ? 0.32 : 0.09, "square", 0.055, times[i]));
  }

  playLevelUp() {
    const notes = [392, 523, 659, 784, 1046, 1318];
    notes.forEach((n, i) => this.tone(n, i === notes.length - 1 ? 0.42 : 0.1, "square", 0.06, i * 0.085));
    notes.forEach((n, i) => this.tone(n / 2, i === notes.length - 1 ? 0.42 : 0.1, "triangle", 0.05, i * 0.085));
  }

  playBossRoar() {
    this.tone(165, 0.28, "sawtooth", 0.085, 0, 58);
    this.tone(110, 0.36, "square", 0.07, 0.12, 46);
  }

  playDefeat() {
    const notes = [392, 349, 311, 261];
    notes.forEach((n, i) => this.tone(n, 0.26, "triangle", 0.07, i * 0.18, n * 0.92));
  }

  playScout() {
    this.tone(660, 0.08, "triangle", 0.05, 0);
    this.tone(990, 0.11, "triangle", 0.045, 0.07);
  }

  // Gentle looping 16-bit chiptune BGM scheduler
  startBgm(track = "town") {
    this.bgmTrack = track;
    if (!this.bgmEnabled) {
      this.stopBgmTimerOnly();
      return;
    }
    this.stopBgmTimerOnly();
    const patterns = {
      town: {
        tempoMs: 260,
        lead: [523, 0, 659, 587, 523, 0, 392, 0, 440, 0, 523, 659, 587, 0, 0, 0],
        bass: [131, 0, 196, 0, 165, 0, 196, 0, 175, 0, 131, 0, 147, 0, 196, 0],
      },
      dungeon: {
        tempoMs: 245,
        lead: [330, 0, 392, 440, 392, 0, 330, 294, 262, 0, 330, 294, 247, 0, 220, 0],
        bass: [110, 0, 110, 165, 131, 0, 131, 165, 147, 0, 147, 175, 123, 0, 110, 0],
      },
      battle: {
        tempoMs: 165,
        lead: [440, 440, 523, 440, 659, 587, 523, 494, 440, 523, 659, 784, 659, 587, 523, 494],
        bass: [110, 165, 110, 165, 131, 196, 131, 196, 147, 220, 147, 220, 165, 196, 165, 123],
      },
      boss: {
        tempoMs: 150,
        lead: [294, 330, 349, 440, 349, 330, 294, 277, 294, 440, 587, 523, 440, 349, 330, 277],
        bass: [73, 110, 73, 110, 87, 131, 87, 131, 98, 147, 98, 147, 110, 165, 110, 82],
      },
    };
    const p = patterns[track] || patterns.town;
    this.bgmStep = 0;

    const tick = () => {
      if (!this.bgmEnabled || !this.ctx || this.ctx.state !== "running") return;
      const i = this.bgmStep % p.lead.length;
      const now = this.ctx.currentTime;
      const l = p.lead[i];
      const b = p.bass[i];
      if (l) {
        const osc = this.ctx.createOscillator();
        const g = this.ctx.createGain();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(l, now);
        g.gain.setValueAtTime(0.022, now);
        g.gain.exponentialRampToValueAtTime(0.0001, now + p.tempoMs / 1000 * 0.88);
        osc.connect(g);
        g.connect(this.ctx.destination);
        osc.start(now);
        osc.stop(now + p.tempoMs / 1000);
      }
      if (b) {
        const osc = this.ctx.createOscillator();
        const g = this.ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(b, now);
        g.gain.setValueAtTime(0.026, now);
        g.gain.exponentialRampToValueAtTime(0.0001, now + p.tempoMs / 1000 * 0.92);
        osc.connect(g);
        g.connect(this.ctx.destination);
        osc.start(now);
        osc.stop(now + p.tempoMs / 1000);
      }
      this.bgmStep += 1;
    };

    this.ensureContext();
    this.bgmTimer = window.setInterval(tick, p.tempoMs);
  }

  stopBgmTimerOnly() {
    if (this.bgmTimer) {
      clearInterval(this.bgmTimer);
      this.bgmTimer = null;
    }
  }

  stopBgm() {
    this.stopBgmTimerOnly();
  }
}

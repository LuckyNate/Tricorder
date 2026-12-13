// Sound, from the two microphones.
//
// The phone sends a block of sound about ten times a second: a level in dBFS,
// a direction along the microphone axis, and how sharp that direction was.
// This file keeps the recent blocks, reduces them to one level and one
// direction with a spread, and shows them in cyan. It never invents a
// distance: two microphones cannot give one.

(() => {
  'use strict';

  const core = window.TricorderCore;
  const HISTORY_MS = 3000;
  const SOUND_COLOR = '#61f7f7';
  const MIN_QUALITY = 0.15;

  const samples = [];
  let chip = null;

  function ensureChip() {
    if (chip && chip.isConnected) return chip;
    const top = document.getElementById('detectorTop');
    if (!top) return null;
    chip = document.createElement('div');
    chip.id = 'soundChip';
    chip.hidden = true;
    top.append(chip);
    return chip;
  }

  function reduce(now) {
    if (!samples.length) return null;

    let level = 0;
    let count = 0;
    let angleSum = 0;
    let angleCount = 0;
    let fallbackAngle = 0;
    let bestQuality = 0;

    samples.forEach(sample => {
      level += sample.level;
      count += 1;
      if (sample.quality > bestQuality) {
        bestQuality = sample.quality;
        fallbackAngle = sample.angle;
      }
      if (sample.quality >= MIN_QUALITY) {
        angleSum += sample.angle;
        angleCount += 1;
      }
    });

    const meanAngle = angleCount ? angleSum / angleCount : fallbackAngle;
    let spread = 180;
    if (angleCount > 1) {
      spread = 0;
      samples.forEach(sample => {
        if (sample.quality < MIN_QUALITY) return;
        spread = Math.max(spread, Math.abs(sample.angle - meanAngle));
      });
    }

    return {
      level: count ? level / count : 0,
      angle: meanAngle,
      spread,
      quality: bestQuality,
      count,
      age: now - samples[samples.length - 1].at
    };
  }

  function update() {
    const now = Date.now();
    while (samples.length && now - samples[0].at > HISTORY_MS) samples.shift();

    const target = ensureChip();
    if (!target) return;

    const reduced = reduce(now);
    if (!reduced || reduced.age > 1000) {
      target.hidden = true;
      return;
    }

    const parts = [`Sound ${reduced.level.toFixed(0)} dBFS`];
    if (reduced.quality >= MIN_QUALITY) {
      parts.push(`${Math.round(reduced.angle)}° ±${Math.round(reduced.spread)}°`);
    } else {
      parts.push('direction unclear');
    }
    parts.push(`${reduced.count} samples`);

    target.hidden = false;
    target.textContent = parts.join(' · ');
    target.style.color = SOUND_COLOR;
  }

  core.bridge.on('sound', frame => {
    if (!Number.isFinite(frame.level) || !Number.isFinite(frame.bearing)) return;
    samples.push({
      level: frame.level,
      angle: frame.bearing,
      quality: Number.isFinite(frame.confidence) ? frame.confidence : 0,
      at: Date.now()
    });
    if (samples.length > 240) samples.shift();
    update();
  });

  // Other views ask for the reduced value instead of reading the samples.
  core.soundState = () => reduce(Date.now());
  window.Tricorder = window.Tricorder || {};
  window.Tricorder.soundState = core.soundState;

  window.addEventListener('tricorder:view', update);
})();

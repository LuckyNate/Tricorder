// The range solver: where can the target be, given ranges taken from several
// places?
//
// A single range is a circle around the phone. Ranges from several places cross
// at one point, or at two mirror points. This file returns the point only when
// the readings choose it, and returns null when they cannot.
//
// It works on plain samples: { x, y, z|null, d, s, t } where x is east, y is
// north, z is up, d is the range in metres, s the spread of one reading and t
// the reading time. It touches no DOM and no pose.

(() => {
  'use strict';

  const core = window.TricorderCore || (window.TricorderCore = {});
  const { finite } = core.math;

  const MIN_SOLVE_SAMPLES = 3;
  const MIN_SOLVE_SPAN_METERS = 3;
  const MAX_SOLVE_RESIDUAL = 4;
  // How much better the chosen point must fit than its mirror point, in units
  // of one spread. A tie scores about 0, so even a small margin means the
  // readings really do lean one way.
  const MIRROR_MARGIN = 0.25;
  // The flat track must be this wide before left and right can be told apart.
  const MIN_MIRROR_BASELINE_METERS = 1;

  const WIFI_REFERENCE_DBM = -40;
  const BT_REFERENCE_DBM = -59;
  const WIFI_PATH_LOSS = 2.5;
  const BT_PATH_LOSS = 2.2;
  const MAX_RANGE_METERS = { wifi: 300, bt: 100 };

  // One estimate per target. Every frame may tighten it; no frame may widen it.
  const ESTIMATE_RESET_MS = 15000;
  const MIN_ESTIMATE_SIGMA = 2;
  const MAX_ESTIMATE_SIGMA = 120;

  // Aiming tool: the body and hand block the signal, so strength peaks when the
  // phone points at the target. Slices of the compass hold the evidence.
  const SWEEP_BIN_DEG = 15;
  const SWEEP_BIN_COUNT = 360 / SWEEP_BIN_DEG;
  const SWEEP_MIN_BINS = 5;
  const SWEEP_MIN_PEAK_DB = 3;
  const SWEEP_TTL_MS = 30000;

  // ----- range from signal strength -----

  function distanceFor(kind, rssi, txPower) {
    if (!finite(rssi)) return null;
    const reference = kind === 'wifi'
      ? WIFI_REFERENCE_DBM
      : (finite(txPower) ? Number(txPower) : BT_REFERENCE_DBM);
    const exponent = kind === 'wifi' ? WIFI_PATH_LOSS : BT_PATH_LOSS;
    const meters = Math.pow(10, (reference - Number(rssi)) / (10 * exponent));
    if (!Number.isFinite(meters)) return null;
    const limit = MAX_RANGE_METERS[kind] || 300;
    return Math.min(limit, Math.max(0.5, meters));
  }

  function sigmaFor(distance) {
    return Math.max(2, Number(distance) * 0.35);
  }

  // ----- the mirror helper -----

  // Reflect a point in the vertical plane that holds the sample track. That
  // plane is the one place where the readings cannot tell the two answers
  // apart, so the loser of the two is the mirror image.
  function mirrorAcrossTrack(point, track) {
    const normal = { x: track.normalX, y: track.normalY };
    const offset = (point.x - track.originX) * normal.x + (point.y - track.originY) * normal.y;
    return {
      x: point.x - 2 * offset * normal.x,
      y: point.y - 2 * offset * normal.y
    };
  }

  // The longest horizontal line through two samples, and the horizontal normal
  // of the plane that holds it.
  function trackOf(samples) {
    let span = 0;
    let axisA = samples[0];
    let axisB = samples[1] || samples[0];
    for (let i = 0; i < samples.length; i += 1) {
      for (let j = i + 1; j < samples.length; j += 1) {
        const apart = Math.hypot(samples[i].x - samples[j].x, samples[i].y - samples[j].y);
        if (apart > span) {
          span = apart;
          axisA = samples[i];
          axisB = samples[j];
        }
      }
    }
    const dx = axisB.x - axisA.x;
    const dy = axisB.y - axisA.y;
    const length = Math.hypot(dx, dy);
    if (!(length > 0)) return null;
    return {
      span,
      axisA,
      axisB,
      originX: axisA.x,
      originY: axisA.y,
      normalX: -dy / length,
      normalY: dx / length
    };
  }

  // ----- flat solve -----

  function solveFlat(samples) {
    const track = trackOf(samples);
    if (!track) return null;
    if (track.span < MIN_SOLVE_SPAN_METERS) return null;

    let maxDistance = 0;
    let maxSigma = 0;
    let sumX = 0;
    let sumY = 0;
    samples.forEach(sample => {
      maxDistance = Math.max(maxDistance, sample.d);
      maxSigma = Math.max(maxSigma, sample.s);
      sumX += sample.x;
      sumY += sample.y;
    });
    const centre = { x: sumX / samples.length, y: sumY / samples.length };
    const half = maxDistance + maxSigma * 3 + 10;
    const step = Math.max(0.5, Math.min(5, (half * 2) / 140));

    function cost(x, y) {
      let total = 0;
      for (let i = 0; i < samples.length; i += 1) {
        const sample = samples[i];
        const predicted = Math.hypot(x - sample.x, y - sample.y);
        const residual = (predicted - sample.d) / sample.s;
        total += residual * residual;
      }
      return total;
    }

    let best = null;
    for (let x = centre.x - half; x <= centre.x + half; x += step) {
      for (let y = centre.y - half; y <= centre.y + half; y += step) {
        const value = cost(x, y);
        if (!best || value < best.cost) best = { x, y, cost: value };
      }
    }
    if (!best) return null;

    const fineStep = step / 5;
    const coarse = { x: best.x, y: best.y };
    for (let x = coarse.x - step; x <= coarse.x + step; x += fineStep) {
      for (let y = coarse.y - step; y <= coarse.y + step; y += fineStep) {
        const value = cost(x, y);
        if (value < best.cost) best = { x, y, cost: value };
      }
    }

    if (best.cost / samples.length > MAX_SOLVE_RESIDUAL) return null;

    const mirror = mirrorAcrossTrack(best, track);
    if (cost(mirror.x, mirror.y) - best.cost < MIRROR_MARGIN) return null;

    let spread = 0;
    const spreadStep = step * 2;
    for (let x = best.x - half; x <= best.x + half; x += spreadStep) {
      for (let y = best.y - half; y <= best.y + half; y += spreadStep) {
        if (cost(x, y) <= best.cost + 2.25) {
          spread = Math.max(spread, Math.hypot(x - best.x, y - best.y));
        }
      }
    }

    return {
      x: best.x,
      y: best.y,
      z: null,
      zKnown: false,
      zSigma: null,
      sigma: Math.max(2, Math.min(60, spread * 0.8)),
      cost: best.cost
    };
  }

  // ----- solve with height -----

  function solveFull(samples) {
    const withHeight = samples.filter(sample => finite(sample.z));
    if (withHeight.length < MIN_SOLVE_SAMPLES) return null;

    const track = trackOf(withHeight);
    if (!track) return null;
    // A wave of the hand is a real baseline, but left and right stay unknown
    // without some horizontal movement.
    if (track.span < MIN_MIRROR_BASELINE_METERS) return null;

    let span = 0;
    let maxDistance = 0;
    let maxSigma = 0;
    let sumX = 0;
    let sumY = 0;
    let sumZ = 0;
    let lowZ = Infinity;
    let highZ = -Infinity;

    for (let i = 0; i < withHeight.length; i += 1) {
      const a = withHeight[i];
      sumX += a.x;
      sumY += a.y;
      sumZ += a.z;
      maxDistance = Math.max(maxDistance, a.d);
      maxSigma = Math.max(maxSigma, a.s);
      lowZ = Math.min(lowZ, a.z);
      highZ = Math.max(highZ, a.z);
      for (let j = i + 1; j < withHeight.length; j += 1) {
        const b = withHeight[j];
        const apart = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
        if (apart > span) span = apart;
      }
    }
    if (span < 1.5) return null;

    const count = withHeight.length;
    const centre = { x: sumX / count, y: sumY / count, z: sumZ / count };
    const half = maxDistance + maxSigma * 3 + 10;
    const step = Math.max(1, Math.min(6, (half * 2) / 32));

    function cost(x, y, z) {
      let total = 0;
      for (let i = 0; i < count; i += 1) {
        const sample = withHeight[i];
        const predicted = Math.hypot(x - sample.x, y - sample.y, z - sample.z);
        const residual = (predicted - sample.d) / sample.s;
        total += residual * residual;
      }
      return total;
    }

    let best = null;
    let spread = 0;
    for (let x = centre.x - half; x <= centre.x + half; x += step) {
      for (let y = centre.y - half; y <= centre.y + half; y += step) {
        for (let z = centre.z - half; z <= centre.z + half; z += step) {
          const value = cost(x, y, z);
          if (!best || value < best.cost) {
            best = { x, y, z, cost: value };
          } else if (value <= best.cost + 2.25) {
            spread = Math.max(spread, Math.hypot(x - best.x, y - best.y, z - best.z));
          }
        }
      }
    }
    if (!best) return null;

    const fineStep = step / 6;
    const coarse = { x: best.x, y: best.y, z: best.z };
    for (let x = coarse.x - step; x <= coarse.x + step; x += fineStep) {
      for (let y = coarse.y - step; y <= coarse.y + step; y += fineStep) {
        for (let z = coarse.z - step; z <= coarse.z + step; z += fineStep) {
          const value = cost(x, y, z);
          if (value < best.cost) best = { x, y, z, cost: value };
        }
      }
    }

    if (best.cost / count > MAX_SOLVE_RESIDUAL) return null;

    // The horizontal mirror: the same place, reflected through the plane of the
    // walk. The ranges fit both. Only one of them may be reported, and only if
    // it scores clearly better.
    const mirror = mirrorAcrossTrack(best, track);
    if (cost(mirror.x, mirror.y, best.z) - best.cost < MIRROR_MARGIN) return null;

    // How well the readings pin the height. Move the answer up and down by two
    // metres and see how much worse it scores; a flat curve means the readings
    // do not see the height at all.
    const up = cost(best.x, best.y, best.z + 2);
    const down = cost(best.x, best.y, best.z - 2);
    const worst = Math.max(up - best.cost, down - best.cost, 0.001);
    const zSigma = Math.min(99, Math.max(1, 2 / Math.sqrt(worst)));

    // The same height above the samples and the same height below them often
    // score the same. When they do, the height is a coin toss: report none.
    const mirroredUp = cost(best.x, best.y, 2 * (sumZ / count) - best.z);
    const verticalAmbiguous = mirroredUp - best.cost < MIRROR_MARGIN;

    const verticalSpan = highZ - lowZ;
    const zKnown = verticalSpan >= 0.4 && zSigma <= 2 && !verticalAmbiguous;

    return {
      x: best.x,
      y: best.y,
      z: zKnown ? best.z : null,
      zKnown,
      zSigma: Math.round(zSigma * 10) / 10,
      sigma: Math.max(2, Math.min(60, spread * 0.8)),
      cost: best.cost
    };
  }

  function solve(samples) {
    if (!Array.isArray(samples) || samples.length < MIN_SOLVE_SAMPLES) return null;
    const hasHeight = samples.some(sample => finite(sample.z));
    if (hasHeight) {
      const full = solveFull(samples);
      if (full) return full;
      // With a height present the flat solve would have to ignore it, which
      // invents a track. Better to say the place is unknown.
      return null;
    }
    return solveFlat(samples);
  }

  // ----- bearing sweep -----

  function addSweepSample(target, heading, rssi) {
    if (!target || !finite(heading) || !finite(rssi)) return;
    if (!target.sweep) target.sweep = new Map();
    const normalized = ((Number(heading) % 360) + 360) % 360;
    const bin = Math.floor(normalized / SWEEP_BIN_DEG) % SWEEP_BIN_COUNT;
    const entry = target.sweep.get(bin) || { sum: 0, count: 0, updatedAt: 0 };
    entry.sum += Number(rssi);
    entry.count += 1;
    entry.updatedAt = Date.now();
    target.sweep.set(bin, entry);
  }

  // Average strength per compass slice, smooth across neighbours, then take the
  // strongest slice. A flat sweep gives no direction instead of a fake one.
  function solveBearing(target) {
    const sweep = target && target.sweep;
    if (!sweep || sweep.size < SWEEP_MIN_BINS) return null;

    const now = Date.now();
    const averages = new Array(SWEEP_BIN_COUNT).fill(null);
    sweep.forEach((entry, bin) => {
      if (!entry || entry.count < 1) return;
      if (now - entry.updatedAt > SWEEP_TTL_MS) {
        sweep.delete(bin);
        return;
      }
      averages[bin] = entry.sum / entry.count;
    });

    const smoothed = averages.map((value, bin) => {
      if (value == null) return null;
      let sum = 0;
      let weight = 0;
      for (let offset = -1; offset <= 1; offset += 1) {
        const near = averages[(bin + offset + SWEEP_BIN_COUNT) % SWEEP_BIN_COUNT];
        if (near == null) continue;
        const neighbours = offset === 0 ? 2 : 1;
        sum += near * neighbours;
        weight += neighbours;
      }
      return weight > 0 ? sum / weight : null;
    });

    let bestBin = -1;
    let bestValue = -Infinity;
    let total = 0;
    let count = 0;
    smoothed.forEach((value, bin) => {
      if (value == null) return;
      total += value;
      count += 1;
      if (value > bestValue) {
        bestValue = value;
        bestBin = bin;
      }
    });
    if (bestBin < 0 || count < SWEEP_MIN_BINS) return null;

    const peakAbove = bestValue - total / count;
    if (!(peakAbove >= SWEEP_MIN_PEAK_DB)) return null;

    const previous = smoothed[(bestBin - 1 + SWEEP_BIN_COUNT) % SWEEP_BIN_COUNT];
    const next = smoothed[(bestBin + 1) % SWEEP_BIN_COUNT];
    let refined = 0;
    if (previous != null && next != null) {
      const curvature = previous - 2 * bestValue + next;
      if (Math.abs(curvature) > 1e-6) {
        refined = Math.max(-0.5, Math.min(0.5, (previous - next) / (2 * curvature)));
      }
    }

    const bearing = ((((bestBin + 0.5 + refined) * SWEEP_BIN_DEG) % 360) + 360) % 360;
    return {
      bearing,
      peakAboveDb: peakAbove,
      spreadDegrees: Math.max(12, Math.min(90, 270 / peakAbove))
    };
  }

  // ----- fusion -----

  // Precision over frames: fuse each new candidate into the accepted estimate by
  // weight, and never let the spread grow again. A wild candidate is noise, not
  // truth, unless the accepted estimate is stale.
  function acceptEstimate(target, candidate) {
    if (!target || !candidate) return;
    if (!finite(candidate.x) || !finite(candidate.y)) return;
    if (!finite(candidate.sigma)) return;

    const sigma = Math.max(MIN_ESTIMATE_SIGMA, Math.min(MAX_ESTIMATE_SIGMA, Number(candidate.sigma)));
    const now = Date.now();
    const existing = target.estimate;
    const candidateZ = finite(candidate.z) ? Number(candidate.z) : null;
    const candidateZSigma = finite(candidate.zSigma) ? Number(candidate.zSigma) : null;

    const fresh = {
      x: candidate.x,
      y: candidate.y,
      z: candidateZ,
      zSigma: candidateZSigma,
      sigma,
      updatedAt: now,
      samples: 1
    };

    if (!existing || now - existing.updatedAt > ESTIMATE_RESET_MS) {
      target.estimate = fresh;
      return;
    }

    const gap = Math.hypot(candidate.x - existing.x, candidate.y - existing.y);
    if (gap > existing.sigma * 2.5 + sigma) {
      if (sigma < existing.sigma * 0.5) target.estimate = fresh;
      return;
    }

    const weightExisting = 1 / (existing.sigma * existing.sigma);
    const weightNew = 1 / (sigma * sigma);
    const weightTotal = weightExisting + weightNew;
    const fused = 1 / Math.sqrt(weightTotal);
    // Frames of the same measurement are not independent evidence, so the spread
    // may tighten with averaging but never below half of one frame's spread.
    const floor = Math.max(MIN_ESTIMATE_SIGMA, sigma * 0.5);

    let z = null;
    if (candidateZ != null && finite(existing.z)) {
      z = (Number(existing.z) * weightExisting + candidateZ * weightNew) / weightTotal;
    } else if (candidateZ != null) {
      z = candidateZ;
    } else if (finite(existing.z)) {
      z = Number(existing.z);
    }

    const zSigmas = [existing.zSigma, candidateZSigma]
      .filter(value => finite(value) && Number(value) > 0);

    target.estimate = {
      x: (existing.x * weightExisting + candidate.x * weightNew) / weightTotal,
      y: (existing.y * weightExisting + candidate.y * weightNew) / weightTotal,
      z,
      zSigma: zSigmas.length ? Math.min.apply(null, zSigmas.map(Number)) : null,
      sigma: Math.max(floor, Math.min(existing.sigma, fused)),
      updatedAt: now,
      samples: (existing.samples || 1) + 1
    };
  }

  core.solve = {
    MIN_SOLVE_SAMPLES,
    distanceFor,
    sigmaFor,
    solve,
    addSweepSample,
    solveBearing,
    acceptEstimate
  };
})();

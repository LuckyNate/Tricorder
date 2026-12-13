(() => {
  'use strict';

  const MIN_SOLVE_SAMPLES = 3;
  const MIN_SOLVE_SPAN_METERS = 3;
  const MAX_SOLVE_RESIDUAL = 4;
  // How much better one mirror position must fit than the other one.
  const MIRROR_MARGIN = 2;

  const WIFI_REFERENCE_DBM = -40;
  const BT_REFERENCE_DBM = -59;
  const WIFI_PATH_LOSS = 2.5;
  const BT_PATH_LOSS = 2.2;
  const MAX_RANGE_METERS = { wifi: 300, bt: 100 };

  const WIFI_COLOR = '#39D353';
  const BT_COLOR = '#0082FC';
  const TARGET_TTL_MS = 60000;
  const STALE_MS = 15000;
  const MAX_SAMPLES = 60;
  const SOLVE_INTERVAL_MS = 2000;

  const RANGE_OPTIONS = [20, 50, 100, 500, 1000];

  // Aiming tool: the body and hand block the signal, so strength peaks when the
  // phone points at the target. Slices of the compass hold the evidence.
  const SWEEP_BIN_DEG = 15;
  const SWEEP_BIN_COUNT = 360 / SWEEP_BIN_DEG;
  const SWEEP_MIN_BINS = 5;
  const SWEEP_MIN_PEAK_DB = 3;
  const SWEEP_TTL_MS = 30000;
  const BEARING_INTERVAL_MS = 1000;

  // One estimate per target. Every frame may tighten it; no frame may widen it.
  const ESTIMATE_RESET_MS = 15000;
  const MIN_ESTIMATE_SIGMA = 2;

  function finite(value) {
    if (value === null || value === undefined || value === '') return false;
    return Number.isFinite(Number(value));
  }

  // One spatial model: world-model.js owns the conversion between a place on
  // the Earth and metres east and north.
  function toEnu(latitude, longitude, origin) {
    if (!origin || !finite(latitude) || !finite(longitude)) return null;
    const world = typeof window === 'undefined' ? null : window.WorldModel;
    if (!world || typeof world.geoToEnu !== 'function') return null;
    const point = world.geoToEnu(origin.latitude, origin.longitude, latitude, longitude);
    return point ? { x: point.east, y: point.north } : null;
  }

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

  // A circle of possible places around the phone is not a location.
  // This finds the one place that fits every range observation, and refuses
  // to answer when two mirror-image places fit equally well.
  function solve(samples) {
    if (!Array.isArray(samples) || samples.length < MIN_SOLVE_SAMPLES) return null;
    if (samples.some(sample => finite(sample.z))) {
      const full = solve3d(samples);
      if (full) return full;
    }

    let span = 0;
    let axisA = samples[0];
    let axisB = samples[1];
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
    if (span < MIN_SOLVE_SPAN_METERS) return null;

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
    const center = { x: sumX / samples.length, y: sumY / samples.length };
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
    for (let x = center.x - half; x <= center.x + half; x += step) {
      for (let y = center.y - half; y <= center.y + half; y += step) {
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

    const axisX = axisB.x - axisA.x;
    const axisY = axisB.y - axisA.y;
    const axisLength = axisX * axisX + axisY * axisY;
    if (axisLength <= 0) return null;
    const along = ((best.x - axisA.x) * axisX + (best.y - axisA.y) * axisY) / axisLength;
    const mirror = {
      x: 2 * (axisA.x + along * axisX) - best.x,
      y: 2 * (axisA.y + along * axisY) - best.y
    };
    const mirrorCost = cost(mirror.x, mirror.y);
    if (mirrorCost - best.cost < MIRROR_MARGIN) return null;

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
      sigma: Math.max(2, Math.min(60, spread * 0.8)),
      cost: best.cost
    };
  }

  // Full three-dimension solve: east, north and up. It runs when the samples
  // carry a height, which needs ARCore: the phone's own motion is then good to
  // a centimetre, so a small wave of the hand is a real baseline in all three
  // axes. Without a height the flat solve above runs instead.
  function solve3d(samples) {
    if (!Array.isArray(samples) || samples.length < MIN_SOLVE_SAMPLES) return null;

    let span = 0;
    let maxDistance = 0;
    let maxSigma = 0;
    let sumX = 0;
    let sumY = 0;
    let sumZ = 0;
    let count = 0;
    let lowZ = Infinity;
    let highZ = -Infinity;

    for (let i = 0; i < samples.length; i += 1) {
      const a = samples[i];
      if (!finite(a.z)) continue;
      count += 1;
      sumX += a.x;
      sumY += a.y;
      sumZ += a.z;
      maxDistance = Math.max(maxDistance, a.d);
      maxSigma = Math.max(maxSigma, a.s);
      lowZ = Math.min(lowZ, a.z);
      highZ = Math.max(highZ, a.z);
      for (let j = i + 1; j < samples.length; j += 1) {
        const b = samples[j];
        if (!finite(b.z)) continue;
        const apart = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
        if (apart > span) span = apart;
      }
    }

    if (count < MIN_SOLVE_SAMPLES) return null;
    // ARCore places each sample to a centimetre, so a short wave of the hand
    // is a real baseline. The readings still decide what the height is worth.
    if (span < 1.5) return null;

    const centre = { x: sumX / count, y: sumY / count, z: sumZ / count };
    const half = maxDistance + maxSigma * 3 + 10;
    const step = Math.max(1, Math.min(6, (half * 2) / 32));

    function cost(x, y, z) {
      let total = 0;
      for (let i = 0; i < samples.length; i += 1) {
        const sample = samples[i];
        if (!finite(sample.z)) continue;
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

    // How well the readings pin the height. Move the answer up and down by two
    // metres and see how much worse it scores; a flat curve means the readings
    // do not see the height at all.
    const up = cost(best.x, best.y, best.z + 2);
    const down = cost(best.x, best.y, best.z - 2);
    const worst = Math.max(up - best.cost, down - best.cost, 0.001);
    // The score grows by about (offset / error)^2 away from the answer, so this
    // turns a two metre probe into the height error. One frame of a radio
    // reading is worth a metre at best, so the error never goes below that.
    const zSigma = Math.min(99, Math.max(1, 2 / Math.sqrt(worst)));

    // The same height above the samples and the same height below them often
    // score the same, because ranges are the same both ways. When they do, the
    // height is not known: report none rather than a coin toss.
    const mirrorCost = cost(best.x, best.y, 2 * (sumZ / count) - best.z);
    const mirrored = mirrorCost - best.cost < MIRROR_MARGIN;

    // A height is reported only when the samples changed height by a real
    // amount, the readings pin it, and the mirror is clearly worse.
    const verticalSpan = highZ - lowZ;
    const zKnown = verticalSpan >= 0.4 && zSigma <= 2 && !mirrored;

    return {
      x: best.x,
      y: best.y,
      z: zKnown ? best.z : null,
      zKnown,
      zSigma: Math.round(zSigma * 10) / 10,
      zSpread: verticalSpan,
      sigma: Math.max(2, Math.min(60, spread * 0.8)),
      cost: best.cost
    };
  }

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

  // Aiming tool: place the target at the strongest direction and the measured
  // range. Wide direction gives a wide cloud, never a false exact point.
  function aimingCandidate(target) {
    if (!target || target.distance == null || !target.bearing) return null;
    if (pose.latitude == null || pose.longitude == null) return null;
    const here = toEnu(pose.latitude, pose.longitude, origin);
    if (!here) return null;

    const degrees = Number(target.bearing.bearing);
    if (!finite(degrees)) return null;
    const radians = (degrees * Math.PI) / 180;
    const distance = Number(target.distance);
    const crossRange = distance * Math.tan((Math.min(60, target.bearing.spreadDegrees) * Math.PI) / 180);
    const alongRange = target.sigma == null ? sigmaFor(distance) : Number(target.sigma);

    return {
      x: here.x + Math.sin(radians) * distance,
      y: here.y + Math.cos(radians) * distance,
      sigma: Math.max(3, Math.hypot(crossRange, alongRange))
    };
  }

  // Precision over frames: fuse each new candidate into the accepted estimate by
  // weight, and never let the spread grow again. A wild candidate is noise, not
  // truth, unless the accepted estimate is stale.
  function acceptEstimate(target, candidate) {
    if (!target || !candidate) return;
    if (!finite(candidate.x) || !finite(candidate.y)) return;
    if (!finite(candidate.sigma)) return;

    const sigma = Math.max(MIN_ESTIMATE_SIGMA, Math.min(120, Number(candidate.sigma)));
    const now = Date.now();
    const existing = target.estimate;
    const candidateZ = finite(candidate.z) ? Number(candidate.z) : null;
    const candidateZSigma = finite(candidate.zSigma) ? Number(candidate.zSigma) : null;

    if (!existing || now - existing.updatedAt > ESTIMATE_RESET_MS) {
      target.estimate = {
        x: candidate.x,
        y: candidate.y,
        z: candidateZ,
        zSigma: candidateZSigma,
        sigma,
        updatedAt: now,
        samples: 1
      };
      return;
    }

    const gap = Math.hypot(candidate.x - existing.x, candidate.y - existing.y);
    if (gap > existing.sigma * 2.5 + sigma) {
      if (sigma < existing.sigma * 0.5) {
        target.estimate = {
          x: candidate.x,
          y: candidate.y,
          z: candidateZ,
          zSigma: candidateZSigma,
          sigma,
          updatedAt: now,
          samples: 1
        };
      }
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

    const zSigmas = [existing.zSigma, candidateZSigma].filter(value => finite(value) && Number(value) > 0);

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

  const api = { toEnu, distanceFor, sigmaFor, solve, solveBearing, addSweepSample, aimingCandidate, acceptEstimate };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof document === 'undefined') return;

  // ----- live radar UI -----

  const tricorder = window.Tricorder || (window.Tricorder = {});
  const previous = {
    onLocation: tricorder.onLocation,
    onHeading: tricorder.onHeading,
    onWifiScan: tricorder.onWifiScan,
    onBluetoothScan: tricorder.onBluetoothScan
  };

  const state = {
    range: 20,
    layers: { wifi: true, bt: true }
  };

  const pose = { latitude: null, longitude: null, accuracy: null, heading: 0 };
  let origin = null;
  const targets = new Map();

  function header(value) {
    return String(value == null ? '' : value).trim();
  }

  // Where the phone stood for this reading. In AR the camera's own motion is
  // good to a centimetre, so a small wave of the hand moves the sample in all
  // three axes. That is the baseline the height solve needs. Outside AR the
  // GPS position is all there is, and it has no height.
  let arAnchor = null;

  function samplePosition() {
    const world = typeof window === 'undefined' ? null : window.WorldModel;
    const gps = (pose.latitude != null && pose.longitude != null)
      ? toEnu(pose.latitude, pose.longitude, origin)
      : null;

    const arLive = Boolean(world && typeof world.isArLive === 'function' && world.isArLive());
    const place = arLive && typeof world.arPosition === 'function' ? world.arPosition() : null;
    if (!place) {
      arAnchor = null;
      return gps ? { x: gps.x, y: gps.y, z: null } : null;
    }

    if (!arAnchor) {
      arAnchor = gps ? { x: gps.x - place.east, y: gps.y - place.north } : { x: 0, y: 0 };
    }

    const floorKnown = typeof world.hasFloor === 'function' && world.hasFloor();
    return {
      x: arAnchor.x + place.east,
      y: arAnchor.y + place.north,
      z: floorKnown ? world.eyeHeightMeters() : null
    };
  }

  function observe(kind, id, name, rssi, txPower, sampleTime) {
    const key = kind + ':' + id;
    const now = Date.now();
    let target = targets.get(key);
    if (!target) {
      target = {
        key,
        kind,
        color: kind === 'wifi' ? WIFI_COLOR : BT_COLOR,
        name: '',
        samples: [],
        distance: null,
        sigma: null,
        solution: null,
        bearing: null,
        sweep: null,
        estimate: null,
        lastSolvedAt: 0,
        lastBearingAt: 0,
        lastSampleTime: 0
      };
      targets.set(key, target);
    }

    if (name) target.name = name;
    target.rssi = finite(rssi) ? Number(rssi) : null;
    target.seenAt = now;

    const distance = distanceFor(kind, target.rssi, txPower);
    target.distance = distance;
    target.sigma = distance == null ? null : sigmaFor(distance);

    // Aiming tool: every sample adds a strength reading at the heading held.
    addSweepSample(target, pose.heading, target.rssi);
    if (now - target.lastBearingAt > BEARING_INTERVAL_MS) {
      target.lastBearingAt = now;
      target.bearing = solveBearing(target);
    }

    {
      const position = samplePosition();
      const ordered = Number(sampleTime) || 0;
      if (position && ordered >= target.lastSampleTime) {
        target.lastSampleTime = ordered;

        if (distance != null) {
          target.samples.push({
            x: position.x,
            y: position.y,
            z: position.z,
            d: distance,
            s: target.sigma,
            t: ordered
          });
          while (target.samples.length > MAX_SAMPLES) target.samples.shift();
        }

        // Walking tool: ranges taken from different spots cross into a point.
        if (
          distance != null &&
          target.samples.length >= MIN_SOLVE_SAMPLES &&
          now - target.lastSolvedAt > SOLVE_INTERVAL_MS
        ) {
          target.lastSolvedAt = now;
          target.solution = solve(target.samples);
          if (target.solution) acceptEstimate(target, target.solution);
        }

        // Aiming tool: strongest direction plus the range.
        const aimed = aimingCandidate(target);
        if (aimed) acceptEstimate(target, aimed);
      }
    }
  }

  function ingestWifi(value) {
    const rows = Array.isArray(value) ? value : [];
    rows.forEach(item => {
      if (!item) return;
      const id = header(item.bssid);
      if (!id) return;
      const name = header(item.ssid) || id;
      observe('wifi', id, name, item.rssi, null, item.timestamp);
    });
  }

  function ingestBluetooth(value) {
    const rows = Array.isArray(value) ? value : [];
    rows.forEach(item => {
      if (!item) return;
      const id = header(item.address);
      if (!id) return;
      const name = header(item.name) || id;
      observe('bt', id, name, item.rssi, item.txPower, item.timestamp);
    });
  }

  // The radar keeps its own inputs first, then hands the frame to the map. A
  // fault in the map layer must not blind the radar, and the reverse holds too.
  function forwardToMap(name, args) {
    const handler = previous[name];
    if (typeof handler !== 'function') return;
    try {
      handler.apply(tricorder, args);
    } catch (_) {
      // The map layer reports its own faults; the radar carries on.
    }
  }

  tricorder.onLocation = function () {
    const latitude = Number(arguments[0]);
    const longitude = Number(arguments[1]);
    if (finite(latitude) && finite(longitude)) {
      pose.latitude = latitude;
      pose.longitude = longitude;
      pose.accuracy = finite(arguments[2]) ? Number(arguments[2]) : null;
      if (!origin) origin = { latitude, longitude };
    }
    forwardToMap('onLocation', arguments);
  };

  tricorder.onHeading = function () {
    const heading = Number(arguments[0]);
    if (finite(heading)) pose.heading = ((heading % 360) + 360) % 360;
    forwardToMap('onHeading', arguments);
  };

  tricorder.onWifiScan = function () {
    ingestWifi(arguments[0]);
    forwardToMap('onWifiScan', arguments);
  };

  tricorder.onBluetoothScan = function () {
    ingestBluetooth(arguments[0]);
    forwardToMap('onBluetoothScan', arguments);
  };

  function prune() {
    const now = Date.now();
    targets.forEach((target, key) => {
      if (now - (target.seenAt || 0) > TARGET_TTL_MS) targets.delete(key);
    });
  }

  function relativeToPhone(target) {
    if (!target.estimate || pose.latitude == null) return null;
    const here = toEnu(pose.latitude, pose.longitude, origin);
    if (!here) return null;
    const height = finite(target.estimate.z) ? Number(target.estimate.z) : null;
    const heightSigma = finite(target.estimate.zSigma) ? Number(target.estimate.zSigma) : null;
    const dx = target.estimate.x - here.x;
    const dy = target.estimate.y - here.y;
    return {
      dx,
      dy,
      distance: Math.hypot(dx, dy),
      bearing: ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360,
      sigma: target.estimate.sigma,
      height,
      heightSigma
    };
  }

  // Screen frame: the top of the radar is phone forward, so a target keeps its
  // angle relative to the phone as the phone turns.
  function phoneFrame(dx, dy) {
    const radians = (pose.heading * Math.PI) / 180;
    return {
      forward: dx * Math.sin(radians) + dy * Math.cos(radians),
      right: dx * Math.cos(radians) - dy * Math.sin(radians)
    };
  }

  function targetDistance(target) {
    const placed = relativeToPhone(target);
    if (placed) return placed.distance;
    return target.distance;
  }

  function targetSigma(target) {
    const placed = relativeToPhone(target);
    if (placed) return placed.sigma;
    return target.sigma;
  }

  function summaryFor(target) {
    const placed = relativeToPhone(target);
    if (placed) {
      return `${Math.round(placed.distance)} m · ${Math.round(placed.bearing)}° ±${Math.round(placed.sigma)}`;
    }
    if (target.distance != null) {
      return `≈${Math.round(target.distance)} m ±${Math.round(target.sigma)}`;
    }
    return 'unresolved';
  }

  function visibleTargets() {
    prune();
    // One mode per device, owned by detector-modes.js. Every view reads this
    // list, so a muted device leaves the radar, the map and the AR view.
    const modes = tricorder.detectorModes;
    const list = [];
    targets.forEach(target => {
      if (!state.layers[target.kind]) return;
      if (modes && typeof modes.allows === 'function' && !modes.allows(target.key)) return;
      list.push(target);
    });
    list.sort((a, b) => {
      const da = targetDistance(a);
      const db = targetDistance(b);
      if (da == null && db == null) return a.name.localeCompare(b.name);
      if (da == null) return 1;
      if (db == null) return -1;
      return da - db;
    });
    return list;
  }

  function ageOpacity(target) {
    const age = Date.now() - (target.seenAt || 0);
    const fresh = Math.max(0, 1 - age / STALE_MS);
    return 0.25 + 0.65 * fresh;
  }

  function drawRing(parts, cx, cy, radius, width, color, opacity) {
    parts.push(
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${radius.toFixed(1)}"` +
      ` fill="none" stroke="${color}" stroke-width="${width.toFixed(1)}" stroke-opacity="${opacity.toFixed(2)}" />`
    );
  }

  function render(doc) {
    const panel = doc.getElementById('radar');
    if (!panel || panel.hidden) return;

    const stage = doc.getElementById('radarStage');
    const svg = doc.getElementById('radarSvg');
    const empty = doc.getElementById('radarEmpty');
    const count = doc.getElementById('radarCount');
    const list = doc.getElementById('radarList');
    if (!stage || !svg || !count || !list) return;

    const size = Math.max(140, Math.min(stage.clientWidth || 0, stage.clientHeight || 0));
    const cx = size / 2;
    const cy = size / 2;
    const radiusPx = Math.max(40, size / 2 - 16);
    const metersToPx = radiusPx / state.range;
    const parts = [];

    svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
    svg.setAttribute('width', size);
    svg.setAttribute('height', size);

    [0.25, 0.5, 0.75, 1].forEach(fraction => {
      const ringMeters = state.range * fraction;
      const label = ringMeters >= 1000
        ? `${ringMeters / 1000} km`
        : `${Math.round(ringMeters)} m`;
      drawRing(parts, cx, cy, radiusPx * fraction, 1, '#2b6b4f', 0.55);
      parts.push(
        `<text x="${(cx + 4).toFixed(1)}" y="${(cy - radiusPx * fraction - 3).toFixed(1)}"` +
        ` fill="#6fae8d" font-size="10" font-family="monospace">${label}</text>`
      );
    });

    // Phone forward is up, so the north mark travels around the rim.
    const headingRadians = (pose.heading * Math.PI) / 180;
    const northX = cx - Math.sin(headingRadians) * (radiusPx - 10);
    const northY = cy - Math.cos(headingRadians) * (radiusPx - 10);
    parts.push(
      `<line x1="${cx}" y1="${(cy - 20).toFixed(1)}" x2="${cx}" y2="${cy.toFixed(1)}"` +
      ` stroke="#9dffc8" stroke-width="2" stroke-linecap="round" />`,
      `<circle cx="${cx}" cy="${cy}" r="4" fill="#39ff88" stroke="#e6fff0" stroke-width="1" />`,
      `<text x="${northX.toFixed(1)}" y="${northY.toFixed(1)}" fill="#6fae8d" font-size="10" text-anchor="middle" font-family="monospace">N</text>`
    );

    const list2 = visibleTargets();
    let drawn = 0;

    list2.forEach(target => {
      const opacity = ageOpacity(target);
      const placed = relativeToPhone(target);

      if (placed) {
        const screen = phoneFrame(placed.dx, placed.dy);
        let px = cx + screen.right * metersToPx;
        let py = cy - screen.forward * metersToPx;
        const offset = Math.hypot(px - cx, py - cy);
        if (offset > radiusPx) {
          const scale = radiusPx / offset;
          px = cx + (px - cx) * scale;
          py = cy + (py - cy) * scale;
        }
        drawRing(parts, px, py, Math.max(4, placed.sigma * metersToPx), 1, target.color, opacity);
        parts.push(
          `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="3.5" fill="${target.color}"` +
          ` fill-opacity="${opacity.toFixed(2)}" />`
        );
        drawn += 1;
        return;
      }

      if (target.distance != null) {
        const ringRadius = target.distance * metersToPx;
        if (ringRadius > radiusPx) return;
        const band = Math.max(1.5, target.sigma * metersToPx * 2);
        drawRing(parts, cx, cy, ringRadius, band, target.color, opacity * 0.55);
        drawn += 1;
      }
    });

    svg.innerHTML = parts.join('');

    if (empty) {
      empty.hidden = drawn > 0;
      empty.textContent = pose.latitude == null
        ? 'Waiting for your position'
        : 'No signals yet';
    }

    count.textContent = `${list2.length} target${list2.length === 1 ? '' : 's'}`;

    list.textContent = '';
    list2.forEach(target => {
      const row = doc.createElement('div');
      row.className = 'radarRow';

      const dot = doc.createElement('span');
      dot.className = 'radarDot';
      dot.style.background = target.color;

      const name = doc.createElement('span');
      name.className = 'radarName';
      name.textContent = target.name;

      const meta = doc.createElement('span');
      meta.className = 'radarMeta';
      meta.textContent = summaryFor(target);

      const age = doc.createElement('span');
      age.className = 'radarAge';
      age.textContent = `${Math.max(0, Math.round((Date.now() - (target.seenAt || Date.now())) / 1000))}s`;

      row.append(dot, name, meta, age);
      list.append(row);
    });
  }

  function buildControls(doc) {
    const top = doc.getElementById('radarTop');
    if (!top) return;

    const ranges = doc.createElement('div');
    ranges.id = 'radarRanges';
    ranges.style.display = 'flex';
    ranges.style.gap = '4px';
    RANGE_OPTIONS.forEach(meters => {
      const button = doc.createElement('button');
      button.type = 'button';
      button.textContent = meters >= 1000 ? '1 km' : `${meters}`;
      button.addEventListener('click', () => {
        state.range = meters;
        syncControls(doc);
      });
      ranges.append(button);
    });

    const layers = doc.createElement('div');
    layers.id = 'radarLayers';
    layers.style.display = 'flex';
    layers.style.gap = '4px';
    [
      { kind: 'wifi', label: 'Wi-Fi' },
      { kind: 'bt', label: 'Bluetooth' }
    ].forEach(layer => {
      const button = doc.createElement('button');
      button.type = 'button';
      button.dataset.layer = layer.kind;
      button.textContent = layer.label;
      button.addEventListener('click', () => {
        state.layers[layer.kind] = !state.layers[layer.kind];
        syncControls(doc);
      });
      layers.append(button);
    });

    const counter = doc.createElement('div');
    counter.id = 'radarCount';

    top.append(ranges, layers, counter);
    syncControls(doc);
  }

  function syncControls(doc) {
    const ranges = doc.getElementById('radarRanges');
    if (ranges) {
      RANGE_OPTIONS.forEach((meters, index) => {
        const button = ranges.children[index];
        if (button) button.className = state.range === meters ? 'radarActive' : '';
      });
    }
    const layers = doc.getElementById('radarLayers');
    if (layers) {
      Array.from(layers.children).forEach(button => {
        const kind = button.dataset.layer;
        button.className = state.layers[kind] ? 'radarActive' : '';
      });
    }
  }

  // Other views project the same solved targets. They read this instead of
  // building a second location model, so range and layer switches stay shared.
  tricorder.radarShared = {
    pose,
    targets,
    relativeToPhone,
    summaryFor,
    ageOpacity,
    visibleTargets,
    RANGE_OPTIONS,
    getRange: () => state.range,
    getLayers: () => state.layers,
    setRange: meters => {
      if (!RANGE_OPTIONS.includes(meters)) return;
      state.range = meters;
      syncControls(document);
    },
    toggleLayer: kind => {
      if (!Object.prototype.hasOwnProperty.call(state.layers, kind)) return;
      state.layers[kind] = !state.layers[kind];
      syncControls(document);
    }
  };

  function init() {
    const panel = document.getElementById('radar');
    if (!panel) return;

    const legend = document.getElementById('radarLegend');
    if (legend) legend.textContent = 'Phone forward is up. Rings show distance from you.';

    buildControls(document);
    render(document);

    window.addEventListener('tricorder:view', event => {
      if (event && event.detail === 'radar') render(document);
    });

    let lastRender = 0;
    const tick = () => {
      const now = performance.now();
      if (now - lastRender > 250) {
        lastRender = now;
        render(document);
      }
      window.requestAnimationFrame(tick);
    };
    window.requestAnimationFrame(tick);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

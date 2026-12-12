(() => {
  'use strict';

  const EARTH_METERS_PER_DEGREE = 111320;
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

  function finite(value) {
    if (value === null || value === undefined || value === '') return false;
    return Number.isFinite(Number(value));
  }

  function toEnu(latitude, longitude, origin) {
    if (!origin || !finite(latitude) || !finite(longitude)) return null;
    const radians = (origin.latitude * Math.PI) / 180;
    return {
      x: (Number(longitude) - origin.longitude) * EARTH_METERS_PER_DEGREE * Math.cos(radians),
      y: (Number(latitude) - origin.latitude) * EARTH_METERS_PER_DEGREE
    };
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

  const api = { toEnu, distanceFor, sigmaFor, solve };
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
        lastSolvedAt: 0,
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

    if (distance != null && pose.latitude != null && pose.longitude != null) {
      const position = toEnu(pose.latitude, pose.longitude, origin);
      const ordered = Number(sampleTime) || 0;
      if (position && ordered >= target.lastSampleTime) {
        target.lastSampleTime = ordered;
        target.samples.push({
          x: position.x,
          y: position.y,
          d: distance,
          s: target.sigma,
          t: ordered
        });
        while (target.samples.length > MAX_SAMPLES) target.samples.shift();

        if (now - target.lastSolvedAt > SOLVE_INTERVAL_MS && target.samples.length >= MIN_SOLVE_SAMPLES) {
          target.lastSolvedAt = now;
          target.solution = solve(target.samples);
        }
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

  tricorder.onLocation = function () {
    if (typeof previous.onLocation === 'function') previous.onLocation.apply(this, arguments);
    const latitude = Number(arguments[0]);
    const longitude = Number(arguments[1]);
    if (!finite(latitude) || !finite(longitude)) return;
    pose.latitude = latitude;
    pose.longitude = longitude;
    pose.accuracy = finite(arguments[2]) ? Number(arguments[2]) : null;
    if (!origin) origin = { latitude, longitude };
  };

  tricorder.onHeading = function () {
    if (typeof previous.onHeading === 'function') previous.onHeading.apply(this, arguments);
    const heading = Number(arguments[0]);
    if (!finite(heading)) return;
    pose.heading = ((heading % 360) + 360) % 360;
  };

  tricorder.onWifiScan = function () {
    if (typeof previous.onWifiScan === 'function') previous.onWifiScan.apply(this, arguments);
    ingestWifi(arguments[0]);
  };

  tricorder.onBluetoothScan = function () {
    if (typeof previous.onBluetoothScan === 'function') previous.onBluetoothScan.apply(this, arguments);
    ingestBluetooth(arguments[0]);
  };

  function prune() {
    const now = Date.now();
    targets.forEach((target, key) => {
      if (now - (target.seenAt || 0) > TARGET_TTL_MS) targets.delete(key);
    });
  }

  function relativeToPhone(target) {
    if (!target.solution || pose.latitude == null) return null;
    const here = toEnu(pose.latitude, pose.longitude, origin);
    if (!here) return null;
    const dx = target.solution.x - here.x;
    const dy = target.solution.y - here.y;
    return {
      dx,
      dy,
      distance: Math.hypot(dx, dy),
      bearing: ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360,
      sigma: target.solution.sigma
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
    const list = [];
    targets.forEach(target => {
      if (!state.layers[target.kind]) return;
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

    const headingRadians = (pose.heading * Math.PI) / 180;
    const needleX = cx + Math.sin(headingRadians) * 20;
    const needleY = cy - Math.cos(headingRadians) * 20;
    parts.push(
      `<line x1="${cx}" y1="${cy}" x2="${needleX.toFixed(1)}" y2="${needleY.toFixed(1)}"` +
      ` stroke="#9dffc8" stroke-width="2" stroke-linecap="round" />`,
      `<circle cx="${cx}" cy="${cy}" r="4" fill="#39ff88" stroke="#e6fff0" stroke-width="1" />`,
      `<text x="${cx}" y="12" fill="#6fae8d" font-size="10" text-anchor="middle" font-family="monospace">N</text>`
    );

    const list2 = visibleTargets();
    let drawn = 0;

    list2.forEach(target => {
      const opacity = ageOpacity(target);
      const placed = relativeToPhone(target);

      if (placed) {
        let px = cx + placed.dx * metersToPx;
        let py = cy - placed.dy * metersToPx;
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

  function init() {
    const panel = document.getElementById('radar');
    if (!panel) return;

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

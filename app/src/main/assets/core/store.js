// One target registry and one observer state.
//
// Sensors put observations in here. Views read targets from here. Nothing else
// keeps a list of targets, and nothing else knows where the phone is.
//
// A target is a plain record:
//   { key, kind, name, color, samples[], distance, sigma, bearing, sweep,
//     estimate|null, seenAt, lastSampleTime }

(() => {
  'use strict';

  const core = window.TricorderCore || (window.TricorderCore = {});
  const { finite, wrapDegrees } = core.math;
  const geo = core.geo;
  const solve = core.solve;

  const WIFI_COLOR = '#39D353';
  const BT_COLOR = '#0082FC';
  const TARGET_TTL_MS = 60000;
  const STALE_MS = 15000;
  const MAX_SAMPLES = 60;
  const SOLVE_INTERVAL_MS = 2000;
  const BEARING_INTERVAL_MS = 1000;
  const RANGE_OPTIONS = [20, 50, 100, 500, 1000];

  const observer = {
    latitude: null,
    longitude: null,
    accuracy: null,
    altitude: null,
    heading: 0
  };

  let origin = null;
  // Sample positions are relative to an anchor. In AR the anchor is where AR
  // started, so a wave of the hand moves the sample by centimetres.
  let arAnchor = null;

  const targets = new Map();
  const settings = { range: 20, layers: { wifi: true, bt: true } };
  const listeners = new Set();

  function notify() {
    listeners.forEach(listener => {
      try {
        listener();
      } catch (_) {
        // One view that is not ready must not stop the others.
      }
    });
  }

  function onChange(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function setLocation(latitude, longitude, accuracy, altitude) {
    if (!finite(latitude) || !finite(longitude)) return false;
    observer.latitude = Number(latitude);
    observer.longitude = Number(longitude);
    observer.accuracy = finite(accuracy) ? Number(accuracy) : null;
    observer.altitude = finite(altitude) ? Number(altitude) : null;
    if (!origin) origin = { latitude: observer.latitude, longitude: observer.longitude };
    return true;
  }

  function setHeading(heading) {
    if (!finite(heading)) return false;
    observer.heading = wrapDegrees(heading);
    return true;
  }

  function observerPoint() {
    if (!origin || observer.latitude == null) return null;
    const point = geo.geoToEnu(origin.latitude, origin.longitude, observer.latitude, observer.longitude);
    return point ? { x: point.east, y: point.north } : null;
  }

  // Where the phone stood for this reading, in metres east and north from the
  // origin, plus its height above the floor when ARCore found one.
  function samplePosition() {
    const world = core.pose;
    const gps = observerPoint();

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

  function ensureTarget(kind, id) {
    const key = `${kind}:${id}`;
    let target = targets.get(key);
    if (target) return target;

    target = {
      key,
      kind,
      color: kind === 'wifi' ? WIFI_COLOR : BT_COLOR,
      name: '',
      samples: [],
      distance: null,
      sigma: null,
      bearing: null,
      sweep: null,
      estimate: null,
      lastSolvedAt: 0,
      lastBearingAt: 0,
      lastSampleTime: 0,
      seenAt: 0
    };
    targets.set(key, target);
    return target;
  }

  function observe(kind, id, name, rssi, txPower, sampleTime) {
    const target = ensureTarget(kind, id);
    const now = Date.now();

    if (name) target.name = name;
    target.rssi = finite(rssi) ? Number(rssi) : null;
    target.seenAt = now;

    const distance = solve.distanceFor(kind, target.rssi, txPower);
    target.distance = distance;
    target.sigma = distance == null ? null : solve.sigmaFor(distance);

    // Aiming tool: every reading adds a strength sample at the heading held.
    solve.addSweepSample(target, observer.heading, target.rssi);
    if (now - target.lastBearingAt > BEARING_INTERVAL_MS) {
      target.lastBearingAt = now;
      target.bearing = solve.solveBearing(target);
    }

    const position = samplePosition();
    const ordered = Number(sampleTime) || 0;
    if (!position || ordered < target.lastSampleTime) return;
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

    // Walking tool: ranges from different places cross into one point.
    if (
      distance != null &&
      target.samples.length >= solve.MIN_SOLVE_SAMPLES &&
      now - target.lastSolvedAt > SOLVE_INTERVAL_MS
    ) {
      target.lastSolvedAt = now;
      const solution = solve.solve(target.samples);
      if (solution) solve.acceptEstimate(target, solution);
    }

    // Aiming tool: strongest direction plus the range.
    const aimed = aimingCandidate(target);
    if (aimed) solve.acceptEstimate(target, aimed);
  }

  // Aiming tool: place the target at the strongest direction and the measured
  // range. Wide direction gives a wide cloud, never a false exact point.
  function aimingCandidate(target) {
    if (!target || target.distance == null || !target.bearing) return null;
    const here = observerPoint();
    if (!here) return null;

    const degrees = Number(target.bearing.bearing);
    if (!finite(degrees)) return null;
    const step = geo.eastNorthFromBearing(degrees, target.distance);
    if (!step) return null;

    const spread = Math.min(60, Number(target.bearing.spreadDegrees));
    const crossRange = Number(target.distance) * Math.tan((spread * Math.PI) / 180);
    const alongRange = target.sigma == null ? solve.sigmaFor(target.distance) : Number(target.sigma);

    return {
      x: here.x + step.east,
      y: here.y + step.north,
      sigma: Math.max(3, Math.hypot(crossRange, alongRange))
    };
  }

  function ingestWifi(value) {
    const rows = Array.isArray(value) ? value : [];
    rows.forEach(item => {
      if (!item) return;
      const id = String(item.bssid == null ? '' : item.bssid).trim();
      if (!id) return;
      const name = String(item.ssid == null ? '' : item.ssid).trim() || id;
      observe('wifi', id, name, item.rssi, null, item.timestamp);
    });
    notify();
  }

  function ingestBluetooth(value) {
    const rows = Array.isArray(value) ? value : [];
    rows.forEach(item => {
      if (!item) return;
      const id = String(item.address == null ? '' : item.address).trim();
      if (!id) return;
      const name = String(item.name == null ? '' : item.name).trim() || id;
      observe('bt', id, name, item.rssi, item.txPower, item.timestamp);
    });
    notify();
  }

  function prune() {
    const now = Date.now();
    targets.forEach((target, key) => {
      if (now - (target.seenAt || 0) > TARGET_TTL_MS) targets.delete(key);
    });
  }

  // The target's place relative to the phone right now.
  function relativeToPhone(target) {
    if (!target || !target.estimate) return null;
    const here = observerPoint();
    if (!here) return null;

    const dx = target.estimate.x - here.x;
    const dy = target.estimate.y - here.y;
    return {
      dx,
      dy,
      distance: Math.hypot(dx, dy),
      bearing: geo.bearingFromEastNorth(dx, dy),
      sigma: target.estimate.sigma,
      height: finite(target.estimate.z) ? Number(target.estimate.z) : null,
      heightSigma: finite(target.estimate.zSigma) ? Number(target.estimate.zSigma) : null
    };
  }

  function distanceOf(target) {
    const placed = relativeToPhone(target);
    if (placed) return placed.distance;
    return target.distance;
  }

  function visibleTargets() {
    prune();
    const modes = window.Tricorder && window.Tricorder.detectorModes;
    const list = [];
    targets.forEach(target => {
      if (!settings.layers[target.kind]) return;
      if (modes && typeof modes.allows === 'function' && !modes.allows(target.key)) return;
      list.push(target);
    });
    list.sort((a, b) => {
      const da = distanceOf(a);
      const db = distanceOf(b);
      if (da == null && db == null) return String(a.name).localeCompare(String(b.name));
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

  function summaryFor(target) {
    const placed = relativeToPhone(target);
    const format = core.format;
    if (placed) {
      return `${format.metres(placed.distance)} · ${format.degrees(placed.bearing)} ${format.spread(placed.sigma)}`;
    }
    if (target.distance != null) {
      return `${format.metres(target.distance)} ${format.spread(target.sigma)}`;
    }
    return 'unresolved';
  }

  function setRange(meters) {
    if (!RANGE_OPTIONS.includes(Number(meters))) return false;
    settings.range = Number(meters);
    notify();
    return true;
  }

  function toggleLayer(kind) {
    if (!Object.prototype.hasOwnProperty.call(settings.layers, kind)) return false;
    settings.layers[kind] = !settings.layers[kind];
    notify();
    return settings.layers[kind];
  }

  core.store = {
    pose: observer,
    targets,
    RANGE_OPTIONS,
    onChange,
    notify,
    setLocation,
    setHeading,
    samplePosition,
    observe,
    ingestWifi,
    ingestBluetooth,
    prune,
    relativeToPhone,
    visibleTargets,
    ageOpacity,
    summaryFor,
    getRange: () => settings.range,
    getLayers: () => settings.layers,
    setRange,
    toggleLayer,
    hasPosition: () => observer.latitude != null
  };
})();

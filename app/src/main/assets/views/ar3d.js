// AR 3D view: the rear camera picture with the map on the ground and the radar
// targets drawn over it.
//
// One target model: this file reads the solved targets from core/store.js. It
// never solves a position of its own.
//
// One spatial model: every camera direction, eye height, field of view and
// projection comes from core/pose.js. This file adds no offsets, no CSS
// rotations and no second copy of that maths.

(() => {
  'use strict';

  const DEG = Math.PI / 180;

  if (!window.WorldModel) throw new Error('AR 3D loaded before the pose model');
  const WorldModel = window.WorldModel;
  const core = window.TricorderCore;
  const store = core.store;

  // A draw costs a full clear, a projection of every target and a map plane.
  // Ten draws a second keep up with the fastest reading, and a still phone
  // costs one draw a second.
  const RENDER_INTERVAL_MS = 100;
  const STILL_DRAW_MS = 1000;
  const MIN_MARKER_PX = 7;
  const MAX_MARKER_PX = 90;
  const DOT_PX = 4;
  const HORIZON_METERS = 300;
  // The phone's web view can hold the camera request open. These limits keep
  // the view usable instead of waiting forever.
  const CAMERA_START_TIMEOUT_MS = 8000;
  const CAMERA_PICTURE_TIMEOUT_MS = 2500;

  const tricorder = window.Tricorder || (window.Tricorder = {});

  let groundMap = null;

  // ARCore runs on the native side and owns the camera. While it tracks, this
  // view draws its overlays and leaves the picture alone.
  let arLive = false;
  let arArmed = false;
  let arFallbackTimer = null;
  const AR_FALLBACK_MS = 9000;

  let panel = null;
  let video = null;
  let canvas = null;
  let context = null;
  let top = null;
  let empty = null;
  let list = null;
  let count = null;

  let stream = null;
  let cameraState = 'idle';
  let cameraMessage = '';
  let cameraTimer = null;
  let running = false;
  let looping = false;
  let lastRender = 0;

  // The view draws only when something new arrives: a reading, a target, or a
  // second of time for the age labels.
  let poseVersion = 0;
  let drawnPoseVersion = -1;
  let drawnTargets = null;
  let drawnAt = 0;

  function finite(value) {
    if (value === null || value === undefined || value === '') return false;
    return Number.isFinite(Number(value));
  }

  function wrapDegrees(value) {
    return ((Number(value) % 360) + 360) % 360;
  }

  // ----- camera stream -----

  function setEmptyText() {
    if (!empty) return;
    // The ground and the markers sit on the floor ARCore finds. Without it the
    // height would be a guess, so the view says what is missing.
    if (WorldModel.isArLive() && !WorldModel.hasFloor()) {
      empty.hidden = false;
      empty.textContent = 'Move the phone to find the floor';
      return;
    }
    if (arArmed && !WorldModel.isArLive()) {
      empty.hidden = false;
      empty.textContent = 'Starting AR tracking';
      return;
    }
    if (cameraState === 'starting') {
      empty.hidden = false;
      empty.textContent = 'Starting camera';
      return;
    }
    if (cameraState === 'failed' || cameraState === 'nopicture') {
      empty.hidden = false;
      empty.textContent = cameraMessage || 'Camera unavailable';
      return;
    }

    const shared = store;
    const total = shared ? shared.visibleTargets().length : 0;
    if (total === 0) {
      empty.hidden = false;
      empty.textContent = 'No signals yet';
      return;
    }
    empty.hidden = true;
  }

  function clearCameraTimer() {
    if (cameraTimer) {
      clearTimeout(cameraTimer);
      cameraTimer = null;
    }
  }

  function cameraFailed(message) {
    clearCameraTimer();
    cameraState = 'failed';
    cameraMessage = message;
    setEmptyText();
  }

  async function startCamera() {
    if (!video || arLive) return;
    if (stream || cameraState === 'starting') return;

    cameraState = 'starting';
    cameraMessage = '';
    setEmptyText();

    clearCameraTimer();
    cameraTimer = setTimeout(() => {
      cameraTimer = null;
      if (cameraState !== 'starting') return;
      cameraFailed('Camera did not start — tap to retry');
    }, CAMERA_START_TIMEOUT_MS);

    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      cameraFailed('Camera not available — targets still drawn');
      return;
    }

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' } }
      });
    } catch (error) {
      stream = null;
      cameraFailed('Camera blocked or missing — targets still drawn');
      return;
    }

    // The stream is live now. Playback may still be refused by the web view,
    // so the state must not wait for it.
    clearCameraTimer();
    video.muted = true;
    video.srcObject = stream;
    cameraState = 'live';
    cameraMessage = '';
    setEmptyText();

    try {
      const playing = video.play();
      if (playing && typeof playing.catch === 'function') playing.catch(() => {});
    } catch (_) {}

    // A refused picture leaves the video empty. Say so instead of showing black.
    cameraTimer = setTimeout(() => {
      cameraTimer = null;
      if (cameraState !== 'live') return;
      if (video.videoWidth > 0) return;
      cameraState = 'nopicture';
      cameraMessage = 'Camera picture blocked — tap to retry';
      setEmptyText();
    }, CAMERA_PICTURE_TIMEOUT_MS);
  }

  function stopCamera() {
    clearCameraTimer();
    if (stream) {
      stream.getTracks().forEach(track => {
        try { track.stop(); } catch (_) {}
      });
      stream = null;
    }
    if (video) {
      try { video.srcObject = null; } catch (_) {}
    }
    cameraState = 'idle';
    cameraMessage = '';
  }

  // ----- drawing -----

  function drawHorizon(width, ratio) {
    const basis = WorldModel.cameraBasis();
    const groundLength = Math.hypot(basis.forward.x, basis.forward.z);
    if (!(groundLength > 0.001)) return;

    const placed = WorldModel.project({
      x: (basis.forward.x / groundLength) * HORIZON_METERS,
      y: 0,
      z: (basis.forward.z / groundLength) * HORIZON_METERS
    });
    if (!placed) return;

    context.save();
    context.strokeStyle = 'rgba(57, 211, 83, 0.30)';
    context.lineWidth = 1 * ratio;
    context.beginPath();
    context.moveTo(0, placed.y);
    context.lineTo(width, placed.y);
    context.stroke();
    context.restore();
  }

  function markerRadiusPixels(sigma, depth, focal, ratio) {
    const meters = Math.max(0.3, Number(sigma) || 0);
    const radius = Math.atan2(meters, Math.max(WorldModel.NEAR_PLANE_METERS, depth)) * focal;
    return Math.max(MIN_MARKER_PX * ratio, Math.min(MAX_MARKER_PX * ratio, radius));
  }

  function drawTarget(target, local, width, height, ratio, opacity) {
    const radians = local.bearing * DEG;
    const eye = WorldModel.eyeHeightMeters();
    // A solved height puts the marker on the device itself. Without one the
    // marker stays on the floor under it, and says so in its label.
    const solved = finite(local.height) ? Number(local.height) : null;
    const point = {
      x: Math.sin(radians) * local.distance,
      y: solved == null ? -eye : solved - eye,
      z: Math.cos(radians) * local.distance
    };

    const placed = WorldModel.project(point);
    if (!placed) return false;

    const radius = markerRadiusPixels(local.sigma, placed.depth, WorldModel.focalPixels(), ratio);
    const dot = DOT_PX * ratio;

    // Off-screen markers are not drawn and not counted.
    if (
      placed.x < -radius ||
      placed.x > width + radius ||
      placed.y < -radius ||
      placed.y > height + radius
    ) return false;

    context.save();
    context.globalAlpha = opacity;

    context.strokeStyle = target.color;
    context.lineWidth = Math.max(1, 1.2 * ratio);
    context.beginPath();
    context.arc(placed.x, placed.y, radius, 0, Math.PI * 2);
    context.stroke();

    context.fillStyle = target.color;
    context.beginPath();
    context.arc(placed.x, placed.y, dot, 0, Math.PI * 2);
    context.fill();

    const label = `${target.name}`;
    const upSigma = finite(local.heightSigma) ? Number(local.heightSigma) : null;
    const meta = solved == null
      ? `${Math.round(local.distance)} m · ±${Math.round(local.sigma)} m · on floor`
      : `${Math.round(local.distance)} m · ±${Math.round(local.sigma)} m · ${solved.toFixed(1)} m up` +
        (upSigma == null ? '' : ` ±${upSigma.toFixed(1)} m`);

    context.font = `${Math.round(12 * ratio)}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    context.textAlign = 'center';
    context.textBaseline = 'bottom';

    const labelY = placed.y - radius - 6 * ratio;
    context.lineWidth = 3 * ratio;
    context.strokeStyle = 'rgba(0, 0, 0, 0.75)';
    context.strokeText(label, placed.x, labelY);
    context.fillStyle = '#eaffef';
    context.fillText(label, placed.x, labelY);

    context.font = `${Math.round(10 * ratio)}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    const metaY = labelY + 12 * ratio;
    context.strokeText(meta, placed.x, metaY);
    context.fillStyle = target.color;
    context.fillText(meta, placed.x, metaY);

    context.restore();
    return true;
  }

  function renderList(rows) {
    if (!list) return;
    const shared = store;
    list.textContent = '';
    if (!shared) return;

    rows.forEach(target => {
      const row = document.createElement('div');
      row.className = 'radarRow';

      const dot = document.createElement('span');
      dot.className = 'radarDot';
      dot.style.background = target.color;

      const name = document.createElement('span');
      name.className = 'radarName';
      name.textContent = target.name;

      const meta = document.createElement('span');
      meta.className = 'radarMeta';
      meta.textContent = shared.summaryFor(target);

      const age = document.createElement('span');
      age.className = 'radarAge';
      age.textContent = `${Math.max(0, Math.round((Date.now() - (target.seenAt || Date.now())) / 1000))}s`;

      row.append(dot, name, meta, age);
      list.append(row);
    });
  }

  function render() {
    if (!canvas || !context || !panel || panel.hidden) return;

    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(1, Math.round((rect.width || 0) * ratio));
    const height = Math.max(1, Math.round((rect.height || 0) * ratio));

    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    context.clearRect(0, 0, width, height);

    const shared = store;
    if (!shared || typeof shared.visibleTargets !== 'function') return;

    // One view for every layer: the canvas size and the real video shape.
    WorldModel.setView({
      width,
      height,
      videoWidth: video ? video.videoWidth : 0,
      videoHeight: video ? video.videoHeight : 0
    });

    // Everything on the ground needs the measured floor height.
    const floorReady = !WorldModel.isArLive() || WorldModel.hasFloor();

    drawHorizon(width, ratio);

    if (groundMap) {
      groundMap.setActive(floorReady);
      if (floorReady) {
        groundMap.update(shared.pose && shared.pose.latitude, shared.pose && shared.pose.longitude);
        groundMap.render(performance.now());
      }
    }

    // No range limit here: the 3D view has room for every target it can place.
    const rows = shared.visibleTargets();
    const placeable = [];

    rows.forEach(target => {
      const local = shared.relativeToPhone(target);
      if (!local) return;
      if (!finite(local.distance) || local.distance <= 0) return;
      placeable.push({ target, local });
    });

    // Far first, so near markers sit on top.
    placeable.sort((a, b) => b.local.distance - a.local.distance);

    let drawn = 0;
    if (floorReady) {
      placeable.forEach(entry => {
        const opacity = shared.ageOpacity(entry.target);
        if (drawTarget(entry.target, entry.local, width, height, ratio, opacity)) {
          drawn += 1;
        }
      });
    }

    if (count) {
      const parts = [`${rows.length} target${rows.length === 1 ? '' : 's'}`];
      parts.push(`${drawn} on screen`);
      count.textContent = parts.join(' · ');
    }

    setEmptyText();
    renderList(rows);
  }

  // ----- controls -----

  function buildControls() {
    if (!top) return;
    const shared = store;
    if (!shared) return;

    const layers = document.createElement('div');
    layers.id = 'ar3dLayers';
    [
      { kind: 'wifi', label: 'Wi-Fi' },
      { kind: 'bt', label: 'Bluetooth' }
    ].forEach(layer => {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.layer = layer.kind;
      button.textContent = layer.label;
      button.addEventListener('click', () => {
        shared.toggleLayer(layer.kind);
        syncControls();
      });
      layers.append(button);
    });

    const counter = document.createElement('div');
    counter.id = 'ar3dCount';
    count = counter;

    top.append(layers, counter);
    syncControls();
  }

  function syncControls() {
    const shared = store;
    if (!shared) return;

    const layers = document.getElementById('ar3dLayers');
    if (layers) {
      const state = shared.getLayers();
      Array.from(layers.children).forEach(button => {
        const kind = button.dataset.layer;
        button.className = state[kind] ? 'ar3dActive' : '';
      });
    }
  }

  // ----- view lifecycle -----

  function tick(now) {
    if (!running) {
      looping = false;
      return;
    }
    if (now - lastRender >= RENDER_INTERVAL_MS) {
      lastRender = now;
      const rows = store && typeof store.visibleTargets === 'function' ? store.visibleTargets() : [];
      const targets = rows.map(target => `${target.id || target.name}:${target.seenAt || 0}`).join(',');
      const stale = now - drawnAt >= STILL_DRAW_MS;
      // Nothing new since the last draw, and less than a second passed: skip.
      if (poseVersion !== drawnPoseVersion || targets !== drawnTargets || stale) {
        drawnPoseVersion = poseVersion;
        drawnTargets = targets;
        drawnAt = now;
        render();
      }
    }
    window.requestAnimationFrame(tick);
  }

  function startLoop() {
    if (looping) return;
    looping = true;
    lastRender = 0;
    window.requestAnimationFrame(tick);
  }

  // ARCore needs a moment to start tracking. If it never does, fall back to the
  // page's own camera stream so the view is not left empty.
  function armArFallback() {
    if (arFallbackTimer) clearTimeout(arFallbackTimer);
    arFallbackTimer = setTimeout(() => {
      arFallbackTimer = null;
      if (WorldModel.isArLive()) return;
      arArmed = false;
      arLive = false;
      document.body.classList.remove('arCoreLive');
      if (window.TricorderAndroid) {
        try { window.TricorderAndroid.setArView(false); } catch (_) {}
      }
      startCamera();
      setEmptyText();
    }, AR_FALLBACK_MS);
  }

  function requestAr() {
    const bridge = window.TricorderAndroid;
    if (!bridge || typeof bridge.setArView !== 'function') return false;
    arArmed = true;
    try {
      bridge.setArView(true);
    } catch (_) {
      arArmed = false;
      return false;
    }
    armArFallback();
    return true;
  }

  function releaseAr() {
    arArmed = false;
    if (arFallbackTimer) {
      clearTimeout(arFallbackTimer);
      arFallbackTimer = null;
    }
    if (window.TricorderAndroid && typeof window.TricorderAndroid.setArView === 'function') {
      try { window.TricorderAndroid.setArView(false); } catch (_) {}
    }
  }

  // The compass heading and the angle the AR world was turned by. One look at
  // this line tells whether the start direction was taken well.
  let arCalibration = null;

  function renderCalibration() {
    if (!top) return;
    let line = document.getElementById('ar3dCalibration');
    if (!arCalibration) {
      if (line) line.remove();
      return;
    }
    if (!line) {
      line = document.createElement('div');
      line.id = 'ar3dCalibration';
      top.append(line);
    }
    const heading = Math.round(((arCalibration.heading % 360) + 360) % 360);
    const offset = Math.round(((arCalibration.offset % 360) + 360) % 360);
    line.textContent = `Compass ${heading}\u00b0 \u00b7 AR world turned ${offset}\u00b0`;
  }

  core.bridge.on('arCalibration', calibration => {
    arCalibration = { heading: calibration.heading, offset: calibration.offset };
    renderCalibration();
  });

  // ARCore started or stopped. The pose model is already set by the bridge;
  // this view only reacts.
  // A new reading makes the view draw once more. Without ARCore, the compass
  // and the phone matrix are the readings that move.
  core.bridge.on('arPose', () => { poseVersion += 1; });
  core.bridge.on('heading', () => { if (!arLive) poseVersion += 1; });
  core.bridge.on('orientation', () => { if (!arLive) poseVersion += 1; });

  core.bridge.on('arSession', next => {
    arLive = next;
    document.body.classList.toggle('arCoreLive', next);
    if (next) {
      arArmed = true;
      if (arFallbackTimer) {
        clearTimeout(arFallbackTimer);
        arFallbackTimer = null;
      }
      stopCamera();
    } else {
      // AR is not running: use the page's own camera picture again.
      arArmed = false;
      if (arFallbackTimer) {
        clearTimeout(arFallbackTimer);
        arFallbackTimer = null;
      }
      if (running) startCamera();
    }
    setEmptyText();
  });

  function onViewChange(name) {
    const active = name === 'ar3d';
    // The view bar hides the radar and detector panels itself; this panel
    // shows and hides itself so the shared view code stays untouched.
    if (panel) panel.hidden = !active;
    running = active;
    if (groundMap) groundMap.setActive(active);
    if (active) {
      syncControls();
      const armed = requestAr();
      if (!armed) startCamera();
      startLoop();
    } else {
      releaseAr();
      stopCamera();
    }
  }

  function init() {
    panel = document.getElementById('ar3d');
    if (!panel) return;

    video = document.getElementById('ar3dFeed');
    canvas = document.getElementById('ar3dCanvas');
    top = document.getElementById('ar3dTop');
    empty = document.getElementById('ar3dEmpty');
    list = document.getElementById('ar3dList');

    if (!canvas || typeof canvas.getContext !== 'function') return;
    context = canvas.getContext('2d');
    if (!context) return;

    if (window.GroundMap) {
      try {
        groundMap = new window.GroundMap(panel);
      } catch (_) {
        groundMap = null;
      }
    }

    buildControls();
    render();

    // A stuck or blocked camera can be retried with a tap on the message.
    if (empty) {
      empty.style.pointerEvents = 'auto';
      empty.addEventListener('click', () => {
        if (cameraState === 'starting' || cameraState === 'live') return;
        stopCamera();
        startCamera();
      });
    }

    window.addEventListener('tricorder:view', event => {
      if (event && event.detail) onViewChange(String(event.detail));
    });

    // The view bar starts on the map, so the camera stays off until the user
    // opens AR 3D.
    if (!panel.hidden) onViewChange('ar3d');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

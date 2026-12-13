(() => {
  const status = document.getElementById('status');
  const telemetry = document.getElementById('telemetry');
  const mapHost = document.getElementById('map');

  const NOTICE_DURATION_MS = 12000;
  let noticeUntil = 0;
  let noticeTimer = null;

  function mapStatusText() {
    return hasLocation ? 'Third-person map live' : 'Third-person map — waiting for GPS';
  }

  function setStatus(message) {
    if (!status) return;
    if (Date.now() < noticeUntil) return;
    status.textContent = String(message || '');
  }

  // Native notices (updates, permissions) own the status line for a short time,
  // then the map status comes back by itself.
  function showNotice(message) {
    const text = String(message || '').trim();
    if (!status || !text) return;
    noticeUntil = Date.now() + NOTICE_DURATION_MS;
    status.textContent = text;
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      noticeTimer = null;
      noticeUntil = 0;
      status.textContent = mapStatusText();
    }, NOTICE_DURATION_MS);
  }

  function fail(error) {
    const message = error && error.message ? error.message : String(error || 'unknown error');
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = null;
    noticeUntil = 0;
    setStatus(`MAP FAULT: ${message}`);
  }

  if (!window.maplibregl || !window.THREE || !mapHost) {
    fail('MapLibre/Three.js failed to load');
    return;
  }

  const CHASE_PITCH = 60;
  const START_ZOOM = 18;
  const MIN_ZOOM = 1;
  const ZOOM_LIMIT = 16;
  const PHONE_DOT_SIZE_PX = 10;
  const PHONE_HEIGHT_AGL_METERS = 1.86;
  const MAX_TRUSTED_VERTICAL_ACCURACY_METERS = 100;
  const MAX_REASONABLE_HEIGHT_ABOVE_GROUND_METERS = 180;
  const TERRAIN_SOURCE_ID = 'tricorder-terrain';
  const TERRAIN_SAMPLE_ZOOM = 14;
  const DETECTION_SOURCE_ID = 'tricorder-detections';
  const DETECTION_RING_SOURCE_ID = 'tricorder-detection-rings';
  const DETECTION_HALO_LAYER_ID = 'tricorder-detection-halo';
  const DETECTION_SYNC_MS = 400;
  const DETECTION_RING_POINTS = 48;
  const DETECTION_HALO_MAX_PX = 160;
  const EARTH_RADIUS_METERS = 6371000;
  const WEB_MERCATOR_CIRCUMFERENCE_METERS = 40075016.686;
  const MAX_WEB_MERCATOR_ZOOM = 22;

  let map = null;
  let terrainSampler = null;
  let terrainSamplerHost = null;
  let terrainSamplerReady = false;
  let phoneMarker = null;
  let hasLocation = false;
  let lastLocation = null;
  let lastHeading = 0;
  let lastResolvedAltitude = null;
  let lastGroundElevation = null;
  let pinchStartDistance = null;
  let pinchStartZoom = null;
  let detectionTimer = null;
  let mapViewActive = true;

  // Number(null) and Number('') are both 0, so a missing value must be rejected
  // before the number check. Otherwise "unknown" reads as a real measurement.
  function finite(value) {
    if (value === null || value === undefined || value === '') return false;
    return Number.isFinite(Number(value));
  }

  // The map reports no zoom until it is ready, and the HUD must not break on that.
  function currentZoom() {
    if (!map || typeof map.getZoom !== 'function') return null;
    const zoom = map.getZoom();
    return finite(zoom) ? Number(zoom) : null;
  }

  function rawAltitude() {
    return lastLocation && finite(lastLocation.altitude)
      ? Number(lastLocation.altitude)
      : null;
  }

  function verticalAccuracy() {
    return lastLocation && finite(lastLocation.verticalAccuracy)
      ? Math.max(0, Number(lastLocation.verticalAccuracy))
      : null;
  }

  function groundSampleLooksResolved(value) {
    if (!finite(value)) return false;
    const ground = Number(value);
    const altitude = rawAltitude();
    const accuracy = verticalAccuracy();

    // A zero DEM result can be a transient/unresolved sample while tiles load.
    // Do not let it drag a clearly elevated GPS fix down to sea level.
    if (
      ground === 0 &&
      finite(altitude) &&
      altitude > 30 &&
      (!finite(accuracy) || accuracy <= MAX_TRUSTED_VERTICAL_ACCURACY_METERS)
    ) {
      return false;
    }

    return true;
  }

  function createTerrainSampler() {
    if (terrainSampler) return;

    terrainSamplerHost = document.createElement('div');
    terrainSamplerHost.setAttribute('aria-hidden', 'true');
    terrainSamplerHost.style.position = 'fixed';
    terrainSamplerHost.style.left = '-512px';
    terrainSamplerHost.style.top = '-512px';
    terrainSamplerHost.style.width = '256px';
    terrainSamplerHost.style.height = '256px';
    terrainSamplerHost.style.opacity = '0';
    terrainSamplerHost.style.pointerEvents = 'none';
    terrainSamplerHost.style.zIndex = '-1';
    document.body.appendChild(terrainSamplerHost);

    terrainSampler = new window.maplibregl.Map({
      container: terrainSamplerHost,
      center: [0, 0],
      zoom: TERRAIN_SAMPLE_ZOOM,
      interactive: false,
      attributionControl: false,
      renderWorldCopies: false,
      fadeDuration: 0,
      style: {
        version: 8,
        sources: {
          [TERRAIN_SOURCE_ID]: {
            type: 'raster-dem',
            url: 'https://demotiles.maplibre.org/terrain-tiles/tiles.json',
            tileSize: 256
          }
        },
        terrain: {
          source: TERRAIN_SOURCE_ID,
          exaggeration: 1
        },
        layers: [
          {
            id: 'terrain-sampler-background',
            type: 'background',
            paint: { 'background-color': '#000000' }
          }
        ]
      }
    });

    terrainSampler.on('load', () => {
      terrainSamplerReady = true;
      syncTerrainSampler();
    });

    terrainSampler.on('sourcedata', event => {
      if (event && event.sourceId === TERRAIN_SOURCE_ID && lastLocation) {
        resolvePhoneAltitude();
        setTelemetry();
      }
    });
  }

  function syncTerrainSampler() {
    if (!terrainSampler || !terrainSamplerReady || !lastLocation) return;
    terrainSampler.jumpTo({
      center: [lastLocation.longitude, lastLocation.latitude],
      zoom: TERRAIN_SAMPLE_ZOOM,
      pitch: 0,
      bearing: 0
    });
    terrainSampler.triggerRepaint();
  }

  function terrainElevation(latitude, longitude) {
    if (
      !terrainSampler ||
      !terrainSamplerReady ||
      typeof terrainSampler.queryTerrainElevation !== 'function'
    ) return null;

    try {
      const value = terrainSampler.queryTerrainElevation([
        Number(longitude),
        Number(latitude)
      ]);
      return groundSampleLooksResolved(value) ? Number(value) : null;
    } catch (_) {
      return null;
    }
  }

  function resolvePhoneAltitude() {
    if (!lastLocation) return null;

    const altitude = rawAltitude();
    const accuracy = verticalAccuracy();
    const groundElevation = terrainElevation(lastLocation.latitude, lastLocation.longitude);

    if (finite(groundElevation)) {
      lastGroundElevation = groundElevation;

      const tolerance = Math.max(12, finite(accuracy) ? accuracy * 2.5 : 30);
      const minimumPlausibleAltitude = groundElevation - Math.min(5, tolerance * 0.15);
      const maximumPlausibleAltitude = groundElevation + Math.max(
        MAX_REASONABLE_HEIGHT_ABOVE_GROUND_METERS,
        tolerance * 3
      );
      const rawIsTrustworthy = finite(altitude) &&
        (!finite(accuracy) || accuracy <= MAX_TRUSTED_VERTICAL_ACCURACY_METERS) &&
        altitude >= minimumPlausibleAltitude &&
        altitude <= maximumPlausibleAltitude;

      if (rawIsTrustworthy) {
        lastResolvedAltitude = altitude;
      } else if (
        !finite(lastResolvedAltitude) ||
        lastResolvedAltitude < groundElevation - 5 ||
        lastResolvedAltitude > groundElevation + MAX_REASONABLE_HEIGHT_ABOVE_GROUND_METERS
      ) {
        lastResolvedAltitude = groundElevation + PHONE_HEIGHT_AGL_METERS;
      }

      return lastResolvedAltitude;
    }

    if (
      finite(altitude) &&
      (!finite(accuracy) || accuracy <= MAX_TRUSTED_VERTICAL_ACCURACY_METERS)
    ) {
      lastResolvedAltitude = altitude;
    }

    return lastResolvedAltitude;
  }

  function setTelemetry() {
    if (!telemetry || !lastLocation || !map) return;
    const resolvedAltitude = resolvePhoneAltitude();
    const zoom = currentZoom();
    telemetry.textContent = [
      `${lastLocation.latitude.toFixed(6)}, ${lastLocation.longitude.toFixed(6)}`,
      finite(lastLocation.accuracy) ? `GPS ±${Math.round(lastLocation.accuracy)} m` : '',
      finite(resolvedAltitude) ? `Altitude ${resolvedAltitude.toFixed(1)} m MSL` : '',
      finite(lastGroundElevation) ? `Ground ${lastGroundElevation.toFixed(1)} m MSL` : '',
      finite(lastLocation.verticalAccuracy) ? `Vertical ±${Math.round(lastLocation.verticalAccuracy)} m` : '',
      `Heading ${lastHeading.toFixed(1)}°`,
      finite(zoom) ? `Zoom ${zoom.toFixed(2)}` : '',
      `Third-person pitch ${CHASE_PITCH.toFixed(0)}°`
    ].filter(Boolean).join('\n');
  }

  // The phone stays in the middle of the screen at every zoom and heading.
  function syncChaseCamera() {
    if (!map || !lastLocation) return;
    map.jumpTo({
      center: [lastLocation.longitude, lastLocation.latitude],
      bearing: lastHeading,
      pitch: CHASE_PITCH
    });
  }

  function touchDistance(touches) {
    if (!touches || touches.length < 2) return null;
    const dx = touches[1].clientX - touches[0].clientX;
    const dy = touches[1].clientY - touches[0].clientY;
    return Math.hypot(dx, dy);
  }

  function bindPinchZoom() {
    mapHost.addEventListener('touchstart', event => {
      if (event.touches.length !== 2) return;
      const distance = touchDistance(event.touches);
      if (!finite(distance) || distance <= 0) return;
      pinchStartDistance = distance;
      pinchStartZoom = map.getZoom();
      event.preventDefault();
    }, { passive: false });

    mapHost.addEventListener('touchmove', event => {
      if (event.touches.length !== 2) return;
      if (!finite(pinchStartDistance) || !finite(pinchStartZoom)) return;

      const distance = touchDistance(event.touches);
      if (!finite(distance) || distance <= 0) return;

      const requestedZoom = Math.max(
        MIN_ZOOM,
        pinchStartZoom + Math.log2(distance / pinchStartDistance)
      );

      if (requestedZoom <= ZOOM_LIMIT) {
        map.setZoom(requestedZoom);
        syncChaseCamera();
      }

      setTelemetry();
      event.preventDefault();
    }, { passive: false });

    const endPinch = event => {
      if (event.touches && event.touches.length >= 2) return;
      pinchStartDistance = null;
      pinchStartZoom = null;
      syncChaseCamera();
      setTelemetry();
    };

    mapHost.addEventListener('touchend', endPinch, { passive: false });
    mapHost.addEventListener('touchcancel', endPinch, { passive: false });
  }

  function createPhoneMarker() {
    if (!map || phoneMarker) return;

    const dot = document.createElement('div');
    dot.setAttribute('aria-label', 'Current phone position');
    dot.style.width = `${PHONE_DOT_SIZE_PX}px`;
    dot.style.height = `${PHONE_DOT_SIZE_PX}px`;
    dot.style.boxSizing = 'border-box';
    dot.style.borderRadius = '50%';
    dot.style.background = '#39ff88';
    dot.style.border = '1px solid rgba(230,255,240,0.9)';
    dot.style.boxShadow = '0 0 5px rgba(57,255,136,0.9)';
    dot.style.pointerEvents = 'none';
    dot.style.transition = 'opacity 120ms linear';
    dot.style.willChange = 'transform, opacity';

    phoneMarker = new window.maplibregl.Marker({
      element: dot,
      anchor: 'center',
      pitchAlignment: 'viewport',
      rotationAlignment: 'viewport',
      opacity: 1,
      opacityWhenCovered: 0.35,
      subpixelPositioning: true
    });

    if (lastLocation) {
      phoneMarker
        .setLngLat([lastLocation.longitude, lastLocation.latitude])
        .addTo(map);
    }
  }

  function updatePhoneMarker() {
    if (!map || !lastLocation) return;
    createPhoneMarker();
    if (!phoneMarker) return;

    phoneMarker.setLngLat([lastLocation.longitude, lastLocation.latitude]);
    if (!phoneMarker.getElement().parentNode) phoneMarker.addTo(map);
  }

  // ----- detections on the map view -----

  // The target store holds the state. The map reads it instead of building a
  // second location model, so both views show the same detections.
  function sharedTargets() {
    const shared = window.TricorderCore && window.TricorderCore.store;
    if (!shared || typeof shared.relativeToPhone !== 'function') return null;
    if (typeof shared.visibleTargets !== 'function') return null;
    if (typeof shared.pose !== 'object' || !shared.pose) return null;
    if (!finite(shared.pose.latitude) || !finite(shared.pose.longitude)) return null;
    return shared;
  }

  // MapLibre counts 512 pixel tiles, so one screen pixel covers this much ground.
  function metersPerPixel(latitude) {
    const zoom = currentZoom();
    if (!finite(zoom) || !finite(latitude)) return null;
    const clamped = Math.max(0, Math.min(MAX_WEB_MERCATOR_ZOOM, zoom));
    return (
      WEB_MERCATOR_CIRCUMFERENCE_METERS * Math.cos((Number(latitude) * Math.PI) / 180)
    ) / (512 * Math.pow(2, clamped));
  }

  // A ring of possible places, used when range is known but the direction is not.
  function ringCoordinates(latitude, longitude, radiusMeters) {
    const coordinates = [];
    const latitudeRadians = (Number(latitude) * Math.PI) / 180;
    const longitudeRadians = (Number(longitude) * Math.PI) / 180;
    const angular = Number(radiusMeters) / EARTH_RADIUS_METERS;

    for (let i = 0; i <= DETECTION_RING_POINTS; i += 1) {
      const bearing = (i / DETECTION_RING_POINTS) * Math.PI * 2;
      const pointLatitude = Math.asin(
        Math.sin(latitudeRadians) * Math.cos(angular) +
        Math.cos(latitudeRadians) * Math.sin(angular) * Math.cos(bearing)
      );
      const pointLongitude = longitudeRadians + Math.atan2(
        Math.sin(bearing) * Math.sin(angular) * Math.cos(latitudeRadians),
        Math.cos(angular) - Math.sin(latitudeRadians) * Math.sin(pointLatitude)
      );
      coordinates.push([
        ((pointLongitude * 180) / Math.PI),
        ((pointLatitude * 180) / Math.PI)
      ]);
    }

    return coordinates;
  }

  // The spread grows with distance on screen, so the halo shows real uncertainty.
  function updateDetectionSpread() {
    if (!map || typeof map.setPaintProperty !== 'function') return;
    const shared = sharedTargets();
    const latitude = shared
      ? Number(shared.pose.latitude)
      : (lastLocation ? lastLocation.latitude : null);
    const scale = metersPerPixel(latitude);
    if (!finite(scale) || scale <= 0) return;

    try {
      map.setPaintProperty(DETECTION_HALO_LAYER_ID, 'circle-radius', [
        'min',
        DETECTION_HALO_MAX_PX,
        ['/', ['get', 'sigmaMeters'], Number(scale.toFixed(4))]
      ]);
    } catch (_) {
      // The layer is not ready yet; the next frame tries again.
    }
  }

  function syncDetectionLayers() {
    if (!map || typeof map.getSource !== 'function') return;
    // One spatial model: core/geo.js owns places on the Earth to metres.
    const world = window.WorldModel;
    if (!world || typeof world.enuToGeo !== 'function') return;
    const detectionSource = map.getSource(DETECTION_SOURCE_ID);
    const ringSource = map.getSource(DETECTION_RING_SOURCE_ID);
    if (!detectionSource || !ringSource) return;

    const detectionFeatures = [];
    const ringFeatures = [];
    const shared = mapViewActive ? sharedTargets() : null;

    if (shared) {
      const latitude = Number(shared.pose.latitude);
      const longitude = Number(shared.pose.longitude);

      shared.visibleTargets().forEach(target => {
        if (!target) return;
        const color = target.color || '#39ff88';
        const opacity = typeof shared.ageOpacity === 'function'
          ? Number(shared.ageOpacity(target))
          : 0.8;
        const spread = Number.isFinite(opacity) ? opacity : 0.8;
        const placed = shared.relativeToPhone(target);
        const point = placed && finite(placed.dx) && finite(placed.dy)
          ? world.enuToGeo(latitude, longitude, placed.dx, placed.dy)
          : null;

        if (point) {
          detectionFeatures.push({
            type: 'Feature',
            geometry: {
              type: 'Point',
              coordinates: [point.longitude, point.latitude]
            },
            properties: {
              color,
              sigmaMeters: Math.max(2, finite(placed.sigma) ? Number(placed.sigma) : 2),
              opacity: Number(spread.toFixed(2))
            }
          });
          return;
        }

        // Range known, place not solved: the target is somewhere on this ring.
        if (finite(target.distance)) {
          ringFeatures.push({
            type: 'Feature',
            geometry: {
              type: 'Polygon',
              coordinates: [ringCoordinates(latitude, longitude, Math.max(1, Number(target.distance)))]
            },
            properties: { color, opacity: Number((spread * 0.8).toFixed(2)) }
          });
        }
      });
    }

    detectionSource.setData({ type: 'FeatureCollection', features: detectionFeatures });
    ringSource.setData({ type: 'FeatureCollection', features: ringFeatures });
    updateDetectionSpread();
  }

  function bindDetectionUpdates() {
    window.addEventListener('tricorder:view', event => {
      mapViewActive = !event || !event.detail || event.detail === 'map';
      syncDetectionLayers();
    });

    if (detectionTimer) return;
    detectionTimer = setInterval(() => {
      if (mapViewActive) syncDetectionLayers();
    }, DETECTION_SYNC_MS);
  }

  try {
    map = new window.maplibregl.Map({
      container: mapHost,
      center: [0, 20],
      zoom: 1.5,
      pitch: CHASE_PITCH,
      bearing: 0,
      maxPitch: 85,
      interactive: false,
      attributionControl: true,
      renderWorldCopies: false,
      fadeDuration: 0,
      canvasContextAttributes: { antialias: true },
      style: {
        version: 8,
        sources: {
          osm: {
            type: 'raster',
            tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
            tileSize: 256,
            attribution: '© OpenStreetMap contributors'
          },
          [DETECTION_RING_SOURCE_ID]: {
            type: 'geojson',
            data: { type: 'FeatureCollection', features: [] }
          },
          [DETECTION_SOURCE_ID]: {
            type: 'geojson',
            data: { type: 'FeatureCollection', features: [] }
          }
        },
        layers: [
          {
            id: 'osm',
            type: 'raster',
            source: 'osm',
            minzoom: 0,
            maxzoom: 19
          },
          {
            id: 'tricorder-detection-ring-fill',
            type: 'fill',
            source: DETECTION_RING_SOURCE_ID,
            paint: {
              'fill-color': ['get', 'color'],
              'fill-opacity': 0.06
            }
          },
          {
            id: 'tricorder-detection-ring-line',
            type: 'line',
            source: DETECTION_RING_SOURCE_ID,
            paint: {
              'line-color': ['get', 'color'],
              'line-opacity': ['get', 'opacity'],
              'line-width': 1.5,
              'line-dasharray': [2, 2]
            }
          },
          {
            id: DETECTION_HALO_LAYER_ID,
            type: 'circle',
            source: DETECTION_SOURCE_ID,
            paint: {
              'circle-radius': 0,
              'circle-color': ['get', 'color'],
              'circle-opacity': ['*', ['get', 'opacity'], 0.1],
              'circle-stroke-color': ['get', 'color'],
              'circle-stroke-width': 1,
              'circle-stroke-opacity': ['*', ['get', 'opacity'], 0.45]
            }
          },
          {
            id: 'tricorder-detection-dot',
            type: 'circle',
            source: DETECTION_SOURCE_ID,
            paint: {
              'circle-radius': 5,
              'circle-color': ['get', 'color'],
              'circle-opacity': ['get', 'opacity'],
              'circle-stroke-color': '#eaffef',
              'circle-stroke-width': 1,
              'circle-stroke-opacity': ['*', ['get', 'opacity'], 0.8]
            }
          }
        ]
      }
    });

    bindPinchZoom();
    bindDetectionUpdates();

    map.on('load', () => {
      createTerrainSampler();
      map.resize();
      createPhoneMarker();
      updatePhoneMarker();
      syncTerrainSampler();
      resolvePhoneAltitude();
      syncChaseCamera();
      updateDetectionSpread();
      syncDetectionLayers();
      setStatus(hasLocation ? 'Third-person map live' : 'Third-person map — waiting for GPS');
      setTelemetry();
    });

    // Zooming changes how wide the uncertainty halo looks on screen.
    map.on('move', updateDetectionSpread);

    window.addEventListener('resize', () => {
      map.resize();
      syncChaseCamera();
    });

    let mapErrorCount = 0;
    map.on('error', event => {
      if (!event || !event.error) return;
      mapErrorCount += 1;
      if (!hasLocation) {
        fail(event.error);
      } else if (mapErrorCount === 3) {
        showNotice('Map tiles are not loading — check the internet connection');
      }
    });
  } catch (error) {
    fail(error);
    return;
  }

  // The values this view draws, and the state snapshot it can rebuild from.
  const handlers = {
    onLocation(latitude, longitude, accuracy, altitude, verticalAccuracy) {
      const lat = Number(latitude);
      const lon = Number(longitude);
      if (!finite(lat) || !finite(lon)) return;

      const firstFix = !hasLocation;
      hasLocation = true;
      lastLocation = {
        latitude: lat,
        longitude: lon,
        accuracy: Number(accuracy),
        altitude: Number(altitude),
        verticalAccuracy: Number(verticalAccuracy)
      };

      syncTerrainSampler();
      resolvePhoneAltitude();
      updatePhoneMarker();
      if (firstFix) map.setZoom(START_ZOOM);
      syncChaseCamera();
      syncDetectionLayers();
      map.triggerRepaint();
      setStatus('Third-person map live');
      setTelemetry();
    },

    onHeading(heading) {
      const value = Number(heading);
      if (!finite(value)) return;
      lastHeading = ((value % 360) + 360) % 360;
      syncChaseCamera();
      map.triggerRepaint();
      setTelemetry();
    },

    onOrientationMatrix() {},
    onWifiScan() {},
    onBluetoothScan() {},
    onRadioFrame() {},
    onNearbyNetworkScan() {},
    onHardwareSensorCatalog() {},
    onHardwareSensorFrame() {},
    onGnssFrame() {},
    onNfcTag() {},
    onSensorAvailability() {},

    onStatus(message) {
      showNotice(message);
    },

    snapshotState() {
      return JSON.stringify({
        schemaVersion: 3,
        location: lastLocation,
        heading: lastHeading,
        zoom: map ? map.getZoom() : null,
        pitch: CHASE_PITCH
      });
    },

    restoreState() {
      return true;
    }
  };

  // The bridge owns the Android callbacks. This view listens for the values it
  // draws.
  const core = window.TricorderCore;
  core.bridge.on('location', event => {
    handlers.onLocation(
      event.latitude,
      event.longitude,
      event.accuracy,
      event.altitude,
      event.verticalAccuracy
    );
  });
  core.bridge.on('heading', heading => handlers.onHeading(heading));
  core.bridge.on('status', message => handlers.onStatus(message));

  window.Tricorder = window.Tricorder || {};
  window.Tricorder.snapshotState = handlers.snapshotState;
  window.Tricorder.restoreState = handlers.restoreState;

  setStatus('Loading third-person map');
})();

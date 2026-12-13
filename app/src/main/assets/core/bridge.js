// The one door from Android into the page.
//
// Android calls window.Tricorder.onX(...). Every one of those lands here, is
// turned into one clean value, and is handed to the modules that care. A module
// subscribes; it never wraps another module's handler.
//
// AR pose arrives as one JSON message with named fields, so a missing value can
// never shift the others.

(() => {
  'use strict';

  const core = window.TricorderCore || (window.TricorderCore = {});
  const { finite, wrapDegrees } = core.math;
  const pose = core.pose;
  const store = core.store;

  const tricorder = window.Tricorder || (window.Tricorder = {});
  const subscribers = new Map();

  function on(name, handler) {
    if (typeof handler !== 'function') return () => {};
    if (!subscribers.has(name)) subscribers.set(name, new Set());
    subscribers.get(name).add(handler);
    return () => subscribers.get(name).delete(handler);
  }

  function emit(name, value) {
    const list = subscribers.get(name);
    if (!list) return;
    list.forEach(handler => {
      try {
        handler(value);
      } catch (error) {
        // One module with a fault must not stop the others.
        if (window.console && console.warn) console.warn(`Tricorder ${name}:`, error);
      }
    });
  }

  tricorder.onLocation = function (latitude, longitude, accuracy, altitude, verticalAccuracy) {
    if (!store.setLocation(latitude, longitude, accuracy, altitude)) return;
    emit('location', {
      latitude: Number(latitude),
      longitude: Number(longitude),
      accuracy: finite(accuracy) ? Number(accuracy) : null,
      altitude: finite(altitude) ? Number(altitude) : null,
      verticalAccuracy: finite(verticalAccuracy) ? Number(verticalAccuracy) : null
    });
  };

  tricorder.onHeading = function (heading) {
    if (!finite(heading)) return;
    const value = wrapDegrees(heading);
    pose.setHeading(value);
    store.setHeading(value);
    emit('heading', value);
  };

  tricorder.onOrientationMatrix = function (matrix, displayRotation, declination) {
    if (!pose.setOrientation(matrix, displayRotation, declination)) return;
    emit('orientation', { matrix, displayRotation, declination });
  };

  // The radio sensors own their intake. They listen here for the raw rows.
  tricorder.onWifiScan = function (rows) {
    emit('wifi', rows);
  };

  tricorder.onBluetoothScan = function (rows) {
    emit('bluetooth', rows);
  };

  tricorder.onSensorAvailability = function (sensor, state) {
    emit('sensorAvailability', { sensor: String(sensor || ''), state: String(state || '') });
  };

  // One ARCore frame: { matrix, focal, image, eyeHeight, floor, tracking, position }
  tricorder.onArPose = function (payload) {
    const applied = pose.setArPose(payload);
    if (!applied) return false;
    emit('arPose', payload);
    return true;
  };

  tricorder.onArSession = function (live) {
    const next = live === true || live === 'true';
    pose.setArSession(next);
    emit('arSession', next);
  };

  tricorder.onArCalibration = function (heading, offset) {
    if (!finite(heading) || !finite(offset)) return false;
    emit('arCalibration', { heading: Number(heading), offset: Number(offset) });
    return true;
  };

  tricorder.onSoundFrame = function (levelDb, bearing, confidence) {
    emit('sound', {
      level: Number(levelDb),
      bearing: Number(bearing),
      confidence: finite(confidence) ? Number(confidence) : 0
    });
  };

  tricorder.onStatus = function (message) {
    emit('status', String(message || ''));
  };

  // Frames this build does not draw yet are accepted and passed on, so a new
  // Android frame never throws here.
  ['onHardwareSensorCatalog', 'onHardwareSensorFrame', 'onGnssFrame', 'onNfcTag',
    'onRadioFrame', 'onNearbyNetworkScan'].forEach(name => {
    if (typeof tricorder[name] === 'function') return;
    tricorder[name] = function (payload) {
      emit(name, payload);
    };
  });

  core.bridge = { on, emit };
})();

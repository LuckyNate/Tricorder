// The one authoritative spatial model.
//
// Every file that turns a position into a place on the screen reads this file.
// Nothing else may keep its own copy of these rules:
//   - latitude/longitude to local metres east and north;
//   - the camera direction, from the Android rotation matrix;
//   - eye height above the ground;
//   - the real camera field of view;
//   - the pinhole projection from local metres to screen pixels.
//
// Local axes are x = east, y = up, z = north, in metres, with the phone at the
// origin. That triple is left-handed, so any three.js scene must pass north as
// -z. ground-map.js is the only file that does that switch.

(() => {
  'use strict';

  const DEG = Math.PI / 180;
  const METERS_PER_DEGREE_LAT = 111320;
  const NEAR_PLANE_METERS = 0.5;
  // Field of view across the long side of the camera picture, used until the
  // real lens arrives from Android.
  const DEFAULT_HORIZONTAL_FOV_DEGREES = 65;
  const DEFAULT_EYE_HEIGHT_METERS = 1.6;

  function finite(value) {
    if (value === null || value === undefined || value === '') return false;
    return Number.isFinite(Number(value));
  }

  function wrapDegrees(value) {
    return ((Number(value) % 360) + 360) % 360;
  }

  // ARCore tracking, when the phone supports it. While it runs, it owns the
  // camera direction and the lens, so the sensor matrix and the compass stand
  // aside instead of fighting it.
  const ar = {
    live: false,
    tracking: false,
    focalPixels: 0,
    imageWidth: 0,
    imageHeight: 0,
    // Where the camera is, in metres east, north and up from the AR start.
    // ARCore holds this to about a centimetre, so a small wave of the hand is
    // a real baseline for the position solve.
    position: null
  };

  const state = {
    heading: 0,
    matrix: null,
    displayRotation: 0,
    declination: 0,
    eyeHeight: DEFAULT_EYE_HEIGHT_METERS,
    // True only when ARCore found a floor plane, so the height is measured.
    floorKnown: false,
    view: { width: 1, height: 1, videoWidth: 16, videoHeight: 9 }
  };

  function metresPerDegreeLongitude(latitude) {
    return METERS_PER_DEGREE_LAT * Math.cos(Number(latitude) * DEG);
  }

  // Two places on the Earth to metres east and north of a chosen origin.
  function geoToEnu(originLatitude, originLongitude, latitude, longitude) {
    if (!finite(originLatitude) || !finite(originLongitude)) return null;
    if (!finite(latitude) || !finite(longitude)) return null;
    const originLat = Number(originLatitude);
    const meanLatitude = (originLat + Number(latitude)) * 0.5;
    return {
      east: (Number(longitude) - Number(originLongitude)) * metresPerDegreeLongitude(meanLatitude),
      north: (Number(latitude) - originLat) * METERS_PER_DEGREE_LAT
    };
  }

  function enuToGeo(originLatitude, originLongitude, east, north) {
    if (!finite(originLatitude) || !finite(originLongitude)) return null;
    if (!finite(east) || !finite(north)) return null;
    const originLat = Number(originLatitude);
    const latitude = originLat + Number(north) / METERS_PER_DEGREE_LAT;
    const scale = metresPerDegreeLongitude((originLat + latitude) * 0.5);
    if (!Number.isFinite(scale) || Math.abs(scale) < 1e-6) return null;
    return {
      latitude,
      longitude: Number(originLongitude) + Number(east) / scale
    };
  }

  // ----- camera direction -----

  function screenRightAxis(displayRotation) {
    switch (Number(displayRotation) || 0) {
      case 1: return { x: 0, y: 1, z: 0 };
      case 2: return { x: -1, y: 0, z: 0 };
      case 3: return { x: 0, y: -1, z: 0 };
      default: return { x: 1, y: 0, z: 0 };
    }
  }

  function screenTopAxis(displayRotation) {
    switch (Number(displayRotation) || 0) {
      case 1: return { x: -1, y: 0, z: 0 };
      case 2: return { x: 0, y: -1, z: 0 };
      case 3: return { x: 1, y: 0, z: 0 };
      default: return { x: 0, y: 1, z: 0 };
    }
  }

  // Android matrix rows map a device vector to magnetic east, magnetic north
  // and up. Declination turns that to true north, exactly once.
  function toWorldVector(matrix, declinationDegrees, device) {
    const dx = Number(device.x) || 0;
    const dy = Number(device.y) || 0;
    const dz = Number(device.z) || 0;

    const magneticEast = matrix[0] * dx + matrix[1] * dy + matrix[2] * dz;
    const magneticNorth = matrix[3] * dx + matrix[4] * dy + matrix[5] * dz;
    const up = matrix[6] * dx + matrix[7] * dy + matrix[8] * dz;

    const angle = (finite(declinationDegrees) ? Number(declinationDegrees) : 0) * DEG;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);

    const east = magneticEast * cos + magneticNorth * sin;
    const north = -magneticEast * sin + magneticNorth * cos;
    const length = Math.hypot(east, up, north) || 1;

    return { x: east / length, y: up / length, z: north / length };
  }

  // Heading carries no tilt. It is the fallback only when Android has not sent
  // a rotation matrix yet.
  function cameraBasis() {
    const matrix = state.matrix;
    if (Array.isArray(matrix) && matrix.length === 9) {
      return {
        right: toWorldVector(matrix, state.declination, screenRightAxis(state.displayRotation)),
        up: toWorldVector(matrix, state.declination, screenTopAxis(state.displayRotation)),
        forward: toWorldVector(matrix, state.declination, { x: 0, y: 0, z: -1 })
      };
    }

    const radians = state.heading * DEG;
    return {
      right: { x: Math.cos(radians), y: 0, z: -Math.sin(radians) },
      up: { x: 0, y: 1, z: 0 },
      forward: { x: Math.sin(radians), y: 0, z: Math.cos(radians) }
    };
  }

  // ----- camera optics and screen -----

  // The page camera has no lens data, so this is only the field of view used
  // while ARCore is not tracking. ARCore gives the real lens while it runs.
  //
  // The video frame can be turned on its side and can be a centre crop, so the
  // field of view belongs to the long and short sides of the frame, not to
  // fixed horizontal and vertical sides.
  function fieldOfView() {
    const view = state.view;
    const videoWidth = Math.max(1, Number(view.videoWidth) || 16);
    const videoHeight = Math.max(1, Number(view.videoHeight) || 9);
    const longPixels = Math.max(videoWidth, videoHeight);
    const shortPixels = Math.min(videoWidth, videoHeight);
    const landscape = videoWidth >= videoHeight;
    const longField = DEFAULT_HORIZONTAL_FOV_DEGREES;

    const shortField = (2 * Math.atan(
      Math.tan((longField * DEG) / 2) * (shortPixels / longPixels)
    )) / DEG;

    return {
      horizontal: landscape ? longField : shortField,
      vertical: landscape ? shortField : longField
    };
  }

  // The picture is cropped to fill the screen (object-fit: cover), so the focal
  // length is in video pixels and then scaled by the same crop factor.
  function focalPixels() {
    const view = state.view;
    const width = Math.max(1, Number(view.width) || 1);
    const height = Math.max(1, Number(view.height) || 1);
    // ARCore reports the true focal length in camera picture pixels, so the
    // guess about the lens is no longer needed while tracking runs.
    if (ar.live && ar.focalPixels > 0 && ar.imageWidth > 0 && ar.imageHeight > 0) {
      const arCover = Math.max(width / ar.imageWidth, height / ar.imageHeight);
      return ar.focalPixels * arCover;
    }

    const videoWidth = Math.max(1, Number(view.videoWidth) || 16);
    const videoHeight = Math.max(1, Number(view.videoHeight) || 9);

    const horizontal = fieldOfView().horizontal;
    const focalVideo = (videoWidth / 2) / Math.tan((horizontal * DEG) / 2);
    const coverScale = Math.max(width / videoWidth, height / videoHeight);
    return focalVideo * coverScale;
  }

  // Local metres in front of the phone to a screen pixel.
  function project(point) {
    if (!point) return null;
    const basis = cameraBasis();
    const focal = focalPixels();
    const width = Math.max(1, Number(state.view.width) || 1);
    const height = Math.max(1, Number(state.view.height) || 1);

    const camX = point.x * basis.right.x + point.y * basis.right.y + point.z * basis.right.z;
    const camY = point.x * basis.up.x + point.y * basis.up.y + point.z * basis.up.z;
    const camZ = point.x * basis.forward.x + point.y * basis.forward.y + point.z * basis.forward.z;

    if (!(camZ > NEAR_PLANE_METERS)) return null;

    return {
      x: width / 2 + (camX / camZ) * focal,
      y: height / 2 - (camY / camZ) * focal,
      depth: camZ
    };
  }

  // ----- state setters -----

  function setHeading(heading) {
    if (!finite(heading)) return false;
    state.heading = wrapDegrees(heading);
    return true;
  }

  function setOrientation(matrix, displayRotation, declinationDegrees) {
    if (ar.live) return false;
    if (!Array.isArray(matrix) || matrix.length !== 9 || !matrix.every(finite)) return false;
    state.matrix = matrix.map(Number);
    state.displayRotation = finite(displayRotation) ? Number(displayRotation) : 0;
    state.declination = finite(declinationDegrees) ? Number(declinationDegrees) : 0;
    return true;
  }

  function setEyeHeight(meters) {
    const value = Number(meters);
    if (!Number.isFinite(value) || value < 0.5 || value > 3) return false;
    state.eyeHeight = value;
    return true;
  }

  // One ARCore frame: the camera direction, the real lens, the picture size and
  // the height of the camera above the floor it found.
  function setArPose(matrix, focalPx, imageWidth, imageHeight, eyeHeight, floorFound, tracking,
    posEast, posNorth, posUp) {
    if (Array.isArray(matrix) && matrix.length === 9 && matrix.every(finite)) {
      state.matrix = matrix.map(Number);
      state.displayRotation = 0;
      state.declination = 0;
      ar.live = true;
    }
    if (finite(focalPx) && Number(focalPx) > 0) ar.focalPixels = Number(focalPx);
    if (finite(imageWidth) && Number(imageWidth) > 0) ar.imageWidth = Number(imageWidth);
    if (finite(imageHeight) && Number(imageHeight) > 0) ar.imageHeight = Number(imageHeight);
    ar.tracking = tracking === true || tracking === 'true';

    // The camera height is used only when ARCore found the floor. Otherwise
    // the old height stays, and the view says the floor is missing.
    state.floorKnown = floorFound === true || floorFound === 'true';
    if (state.floorKnown && finite(eyeHeight)) {
      const value = Number(eyeHeight);
      if (value > 0.3 && value < 2.6) state.eyeHeight = value;
    }

    if (finite(posEast) && finite(posNorth)) {
      ar.position = {
        east: Number(posEast),
        north: Number(posNorth),
        up: finite(posUp) ? Number(posUp) : 0
      };
    }
    return ar.live;
  }

  function setArSession(active) {
    const next = active === true || active === 'true';
    if (!next) {
      ar.live = false;
      ar.tracking = false;
      ar.focalPixels = 0;
      ar.imageWidth = 0;
      ar.imageHeight = 0;
      ar.position = null;
    }
    return next;
  }

  function setView(view) {
    const source = view || {};
    const width = Number(source.width);
    const height = Number(source.height);
    if (width > 0) state.view.width = width;
    if (height > 0) state.view.height = height;
    if (Number(source.videoWidth) > 0) state.view.videoWidth = Number(source.videoWidth);
    if (Number(source.videoHeight) > 0) state.view.videoHeight = Number(source.videoHeight);
    return { ...state.view };
  }

  const api = {
    DEG,
    METERS_PER_DEGREE_LAT,
    NEAR_PLANE_METERS,
    DEFAULT_HORIZONTAL_FOV_DEGREES,
    DEFAULT_EYE_HEIGHT_METERS,
    finite,
    wrapDegrees,
    metresPerDegreeLongitude,
    geoToEnu,
    enuToGeo,
    cameraBasis,
    fieldOfView,
    focalPixels,
    project,
    setHeading,
    setOrientation,
    setEyeHeight,
    setView,
    setArPose,
    setArSession,
    isArLive: () => ar.live,
    isArTracking: () => ar.tracking,
    hasFloor: () => state.floorKnown,
    arPosition: () => (ar.position ? { ...ar.position } : null),
    eyeHeightMeters: () => state.eyeHeight,
    viewSize: () => ({ ...state.view }),
    hasOrientationMatrix: () => Array.isArray(state.matrix) && state.matrix.length === 9
  };

  window.WorldModel = api;

  const tricorder = window.Tricorder || (window.Tricorder = {});

  tricorder.onArPose = function (matrix, focalPx, imageWidth, imageHeight, eyeHeight, floorFound, tracking,
    posEast, posNorth, posUp) {
    return api.setArPose(matrix, focalPx, imageWidth, imageHeight, eyeHeight, floorFound, tracking,
      posEast, posNorth, posUp);
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();

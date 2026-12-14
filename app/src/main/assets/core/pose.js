// The one spatial model: where the camera is, which way it looks, what lens it
// has and where a point in metres lands on the screen.
//
// Nothing else may keep a copy of these rules. Views read this file.
//
// Local axes are x = east, y = up, z = north, in metres, with the phone at the
// origin. ARCore owns the camera direction, the lens and the floor while it
// tracks; the sensor matrix and the compass stand aside then.

(() => {
  'use strict';

  const core = window.TricorderCore || (window.TricorderCore = {});
  const { finite, wrapDegrees, DEG } = core.math;
  const geo = core.geo;

  const NEAR_PLANE_METERS = 0.5;
  // Field of view across the long side of the camera picture, used only while
  // ARCore is not tracking. ARCore gives the real lens while it runs.
  const DEFAULT_HORIZONTAL_FOV_DEGREES = 65;
  const DEFAULT_EYE_HEIGHT_METERS = 1.6;

  const ar = {
    live: false,
    tracking: false,
    focalPixels: 0,
    imageWidth: 0,
    imageHeight: 0,
    // Where the camera is, in metres east, north and up from the AR start, in
    // the AR world itself. This frame never moves, so a reading taken here keeps
    // its place when the world turns to north.
    position: null,
    // How far the AR world is turned from true north, in degrees east. North is
    // read ten times a second, so this value changes while AR runs. A reading is
    // turned by it when the reading is used, never when it is taken.
    turn: 0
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

  function readPayload(value) {
    if (typeof value === 'string') {
      try {
        return JSON.parse(value);
      } catch (_) {
        return null;
      }
    }
    return value && typeof value === 'object' ? value : null;
  }

  // One ARCore frame, as one named message:
  //   { matrix:[9], focal, image:[w,h], eyeHeight, floor, tracking, position:[e,n,u] }
  // A missing field stays missing. Nothing here guesses it.
  function setArPose(value) {
    const payload = readPayload(value);
    if (!payload) return false;

    const matrix = payload.matrix;
    if (Array.isArray(matrix) && matrix.length === 9 && matrix.every(finite)) {
      state.matrix = matrix.map(Number);
      state.displayRotation = 0;
      state.declination = 0;
      ar.live = true;
    }

    if (finite(payload.focal) && Number(payload.focal) > 0) {
      ar.focalPixels = Number(payload.focal);
    }
    const image = Array.isArray(payload.image) ? payload.image : null;
    if (image && finite(image[0]) && Number(image[0]) > 0) ar.imageWidth = Number(image[0]);
    if (image && finite(image[1]) && Number(image[1]) > 0) ar.imageHeight = Number(image[1]);

    ar.tracking = payload.tracking === true || payload.tracking === 'true';

    // The turn of the AR world against true north. It is used on every reading,
    // so the newest reading of north is the one that counts.
    if (finite(payload.turn)) ar.turn = wrapDegrees(Number(payload.turn));

    // The camera height is used only when ARCore found the floor.
    state.floorKnown = payload.floor === true || payload.floor === 'true';
    if (state.floorKnown && finite(payload.eyeHeight)) {
      const height = Number(payload.eyeHeight);
      if (height > 0.3 && height < 2.6) state.eyeHeight = height;
    }

    const position = Array.isArray(payload.position) ? payload.position : null;
    if (position && finite(position[0]) && finite(position[1])) {
      ar.position = {
        east: Number(position[0]),
        north: Number(position[1]),
        up: finite(position[2]) ? Number(position[2]) : 0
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
      ar.turn = 0;
      state.floorKnown = false;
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
    NEAR_PLANE_METERS,
    DEFAULT_HORIZONTAL_FOV_DEGREES,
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
    arTurn: () => ar.turn,
    eyeHeightMeters: () => state.eyeHeight,
    viewSize: () => ({ ...state.view }),
    hasOrientationMatrix: () => Array.isArray(state.matrix) && state.matrix.length === 9,
    heading: () => state.heading,
    finite,
    // The place conversion lives in core/geo.js. These are kept here so older
    // view files find it where they expect it.
    geoToEnu: geo.geoToEnu,
    enuToGeo: geo.enuToGeo
  };

  core.pose = api;
  // Compatibility: the ground map and the 2D map still ask for WorldModel.
  window.WorldModel = api;
})();

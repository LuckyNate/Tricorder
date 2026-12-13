// Small number helpers. No state, no DOM.
//
// Number(null) and Number('') are both 0, so a missing value must be rejected
// before the number check. Otherwise "unknown" reads as a real measurement.

(() => {
  'use strict';

  const core = window.TricorderCore || (window.TricorderCore = {});

  const DEG = Math.PI / 180;

  function finite(value) {
    if (value === null || value === undefined || value === '') return false;
    return Number.isFinite(Number(value));
  }

  function clamp(value, low, high) {
    const number = Number(value);
    if (!Number.isFinite(number)) return low;
    return Math.max(low, Math.min(high, number));
  }

  function wrapDegrees(value) {
    return ((Number(value) % 360) + 360) % 360;
  }

  function toRadians(degrees) {
    return Number(degrees) * DEG;
  }

  function toDegrees(radians) {
    return Number(radians) / DEG;
  }

  function round(value, places) {
    const scale = Math.pow(10, places || 0);
    return Math.round(Number(value) * scale) / scale;
  }

  core.math = { DEG, finite, clamp, wrapDegrees, toRadians, toDegrees, round };
})();

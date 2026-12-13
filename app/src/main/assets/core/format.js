// Every number that the views show goes through here, so the units and the
// rounding are the same in the Radar view, the Detector view and AR 3D.

(() => {
  'use strict';

  const core = window.TricorderCore || (window.TricorderCore = {});
  const { finite } = core.math;

  function metres(value) {
    if (!finite(value)) return '—';
    const number = Number(value);
    if (Math.abs(number) >= 1000) return `${(number / 1000).toFixed(1)} km`;
    return `${Math.round(number)} m`;
  }

  function metresFine(value) {
    if (!finite(value)) return '—';
    return `${Number(value).toFixed(1)} m`;
  }

  function spread(value) {
    if (!finite(value)) return '±—';
    return `±${Math.round(Number(value))} m`;
  }

  function degrees(value) {
    if (!finite(value)) return '—';
    return `${Math.round(((Number(value) % 360) + 360) % 360)}°`;
  }

  function age(seenAt) {
    if (!finite(seenAt)) return '—';
    return `${Math.max(0, Math.round((Date.now() - Number(seenAt)) / 1000))}s`;
  }

  function rssi(value) {
    if (!finite(value)) return '—';
    return `${Math.round(Number(value))} dBm`;
  }

  core.format = { metres, metresFine, spread, degrees, age, rssi };
})();

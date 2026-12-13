// Modes for the detector rows: normal, mute or solo.
//
// This file is the only place that decides which detected devices may be
// shown. Every view reads the target list from core/store.js, and that list
// asks here, so every view obeys the same mode for a device.
//
// A tap on a row moves it on: normal, then mute, then solo, then normal.
// Several rows may be solo at once. While any row is solo, only solo rows are
// shown. A muted row is never shown.

(() => {
  'use strict';

  const core = window.TricorderCore || (window.TricorderCore = {});

  const modes = new Map();
  const listeners = new Set();

  function modeOf(key) {
    return modes.get(String(key)) || 'normal';
  }

  function hasSolo() {
    for (const mode of modes.values()) {
      if (mode === 'solo') return true;
    }
    return false;
  }

  // Normal, then mute, then solo, then normal again.
  function nextMode(key) {
    const id = String(key);
    const mode = modeOf(id);
    if (mode === 'normal') modes.set(id, 'mute');
    else if (mode === 'mute') modes.set(id, 'solo');
    else modes.delete(id);
    notify();
    return modeOf(id);
  }

  function setMode(key, mode) {
    const id = String(key);
    const next = String(mode || '').toLowerCase();
    if (next === 'mute' || next === 'solo') modes.set(id, next);
    else modes.delete(id);
    notify();
    return modeOf(id);
  }

  function clear() {
    if (modes.size === 0) return;
    modes.clear();
    notify();
  }

  // True when the device may be shown in every view.
  function allows(key) {
    const mode = modeOf(key);
    if (mode === 'mute') return false;
    if (mode === 'solo') return true;
    return !hasSolo();
  }

  function onChange(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function notify() {
    listeners.forEach(listener => {
      try {
        listener();
      } catch (_) {
        // A view that is not ready must not stop the others.
      }
    });
  }

  const api = { modeOf, nextMode, setMode, clear, allows, hasSolo, onChange };

  core.modes = api;
  // Views read this name today, through the store.
  window.Tricorder = window.Tricorder || {};
  window.Tricorder.detectorModes = api;
})();

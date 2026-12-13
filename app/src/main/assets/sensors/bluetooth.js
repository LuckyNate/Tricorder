// Bluetooth intake. Android sends one merged set of devices; every address
// with a signal strength becomes evidence in the target store.

(() => {
  'use strict';

  const core = window.TricorderCore;

  core.bridge.on('bluetooth', rows => {
    core.store.ingestBluetooth(rows);
  });
})();

// Wi-Fi intake. Android sends a scan; every access point becomes evidence in
// the target store, keyed by BSSID.

(() => {
  'use strict';

  const core = window.TricorderCore;

  core.bridge.on('wifi', rows => {
    core.store.ingestWifi(rows);
  });
})();

// Boot. This file wires the views and starts the app. It holds no maths and
// draws nothing.
//
// Load order (see index.html): core, sensors, views, then this file.

(() => {
  'use strict';

  const core = window.TricorderCore;
  if (!core) throw new Error('Tricorder boot: core is missing');

  function start() {
    core.dom.bindViewBar();
    core.dom.show('map');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();

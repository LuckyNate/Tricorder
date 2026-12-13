// Elements, panels and the render loop.
//
// One place decides which panel is visible and which view button is lit. Views
// draw inside their own panel; they never show or hide another view.

(() => {
  'use strict';

  const core = window.TricorderCore || (window.TricorderCore = {});
  const VIEWS = ['detector', 'radar', 'map', 'ar3d'];
  let current = 'map';

  function el(tag, className, text) {
    const node = document.createElement(tag || 'div');
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function byId(id) {
    return document.getElementById(id);
  }

  function panelOf(view) {
    return byId(view);
  }

  function show(name) {
    const view = VIEWS.includes(name) ? name : 'map';
    current = view;

    VIEWS.forEach(candidate => {
      const panel = panelOf(candidate);
      if (panel) panel.hidden = candidate !== view;
    });

    // The long sensor text list belongs to the map screen only.
    const hud = byId('hud');
    if (hud) hud.classList.toggle('hudQuiet', view !== 'map');

    const bar = byId('viewBar');
    if (bar) {
      Array.from(bar.children).forEach(button => {
        button.className = button.dataset.view === view ? 'viewActive' : '';
      });
    }

    window.dispatchEvent(new window.CustomEvent('tricorder:view', { detail: view }));
    return view;
  }

  function currentView() {
    return current;
  }

  function bindViewBar() {
    const bar = byId('viewBar');
    if (!bar) return;
    Array.from(bar.children).forEach(button => {
      button.addEventListener('click', () => show(button.dataset.view));
    });
  }

  // A steady loop per view, so no view starts its own timer.
  const loops = new Map();

  function loop(name, intervalMs, work) {
    if (loops.has(name)) return;
    const entry = { last: 0, interval: intervalMs, work };
    loops.set(name, entry);
    const tick = () => {
      const now = performance.now();
      if (now - entry.last >= entry.interval) {
        entry.last = now;
        try {
          entry.work(now);
        } catch (error) {
          if (window.console && console.warn) console.warn(`Tricorder ${name} frame:`, error);
        }
      }
      window.requestAnimationFrame(tick);
    };
    window.requestAnimationFrame(tick);
  }

  core.dom = { el, byId, show, currentView, bindViewBar, loop };
})();

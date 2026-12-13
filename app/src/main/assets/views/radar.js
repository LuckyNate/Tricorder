// Radar view: a top-down circle with the phone in the middle and every target
// in its solved place. Phone forward is up.
//
// This file only draws. Positions come from core/store.js; numbers come from
// core/format.js; the settings (range, layers) are shared with the other views.

(() => {
  'use strict';

  const core = window.TricorderCore;
  const { store, dom, format, geomaths } = {
    store: core.store,
    dom: core.dom,
    format: core.format,
    geomaths: core.math
  };
  const DEG = geomaths.DEG;
  const RENDER_MS = 250;

  let svg = null;
  let stage = null;
  let empty = null;
  let count = null;
  let list = null;
  let rangeRow = null;
  let layerRow = null;

  function drawRing(parts, cx, cy, radius, width, color, opacity) {
    parts.push(
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${radius.toFixed(1)}"` +
      ` fill="none" stroke="${color}" stroke-width="${width.toFixed(1)}" stroke-opacity="${opacity.toFixed(2)}" />`
    );
  }

  // The phone frame: forward is up the screen, right is to the right.
  function phoneFrame(dx, dy) {
    const radians = store.pose.heading * DEG;
    return {
      forward: dx * Math.sin(radians) + dy * Math.cos(radians),
      right: dx * Math.cos(radians) - dy * Math.sin(radians)
    };
  }

  function render() {
    if (!svg || !stage) return;
    if (dom.byId('radar') && dom.byId('radar').hidden) return;

    const size = Math.max(140, Math.min(stage.clientWidth || 0, stage.clientHeight || 0));
    const cx = size / 2;
    const cy = size / 2;
    const radiusPx = Math.max(40, size / 2 - 16);
    const range = store.getRange();
    const metersToPx = radiusPx / range;
    const parts = [];

    svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
    svg.setAttribute('width', size);
    svg.setAttribute('height', size);

    [0.25, 0.5, 0.75, 1].forEach(fraction => {
      const ringMeters = range * fraction;
      drawRing(parts, cx, cy, radiusPx * fraction, 1, '#2b6b4f', 0.55);
      parts.push(
        `<text x="${(cx + 4).toFixed(1)}" y="${(cy - radiusPx * fraction - 3).toFixed(1)}"` +
        ` fill="#6fae8d" font-size="10" font-family="monospace">${format.metres(ringMeters)}</text>`
      );
    });

    // Phone forward is up, so the north mark travels around the rim.
    const headingRadians = store.pose.heading * DEG;
    const northX = cx - Math.sin(headingRadians) * (radiusPx - 10);
    const northY = cy - Math.cos(headingRadians) * (radiusPx - 10);
    parts.push(
      `<line x1="${cx}" y1="${(cy - 20).toFixed(1)}" x2="${cx}" y2="${cy.toFixed(1)}"` +
      ` stroke="#9dffc8" stroke-width="2" stroke-linecap="round" />`,
      `<circle cx="${cx}" cy="${cy}" r="4" fill="#39ff88" stroke="#e6fff0" stroke-width="1" />`,
      `<text x="${northX.toFixed(1)}" y="${northY.toFixed(1)}" fill="#6fae8d" font-size="10" text-anchor="middle" font-family="monospace">N</text>`
    );

    const rows = store.visibleTargets();
    let drawn = 0;

    rows.forEach(target => {
      const opacity = store.ageOpacity(target);
      const placed = store.relativeToPhone(target);

      if (placed) {
        const screen = phoneFrame(placed.dx, placed.dy);
        let px = cx + screen.right * metersToPx;
        let py = cy - screen.forward * metersToPx;
        const offset = Math.hypot(px - cx, py - cy);
        if (offset > radiusPx) {
          const scale = radiusPx / offset;
          px = cx + (px - cx) * scale;
          py = cy + (py - cy) * scale;
        }
        drawRing(parts, px, py, Math.max(4, placed.sigma * metersToPx), 1, target.color, opacity);
        parts.push(
          `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="3.5" fill="${target.color}"` +
          ` fill-opacity="${opacity.toFixed(2)}" />`
        );
        drawn += 1;
        return;
      }

      // Range known, direction not: the target is somewhere on this ring.
      if (target.distance != null) {
        const ringRadius = target.distance * metersToPx;
        if (ringRadius > radiusPx) return;
        const band = Math.max(1.5, target.sigma * metersToPx * 2);
        drawRing(parts, cx, cy, ringRadius, band, target.color, opacity * 0.55);
        drawn += 1;
      }
    });

    svg.innerHTML = parts.join('');

    if (empty) {
      empty.hidden = drawn > 0;
      empty.textContent = store.hasPosition() ? 'No signals yet' : 'Waiting for your position';
    }

    if (count) count.textContent = `${rows.length} target${rows.length === 1 ? '' : 's'}`;

    if (list) {
      list.textContent = '';
      rows.forEach(target => {
        const row = dom.el('div', 'radarRow');
        const dot = dom.el('span', 'radarDot');
        dot.style.background = target.color;
        row.append(
          dot,
          dom.el('span', 'radarName', target.name),
          dom.el('span', 'radarMeta', store.summaryFor(target)),
          dom.el('span', 'radarAge', format.age(target.seenAt))
        );
        list.append(row);
      });
    }
  }

  function syncControls() {
    if (rangeRow) {
      store.RANGE_OPTIONS.forEach((meters, index) => {
        const button = rangeRow.children[index];
        if (button) button.className = store.getRange() === meters ? 'radarActive' : '';
      });
    }
    if (layerRow) {
      const layers = store.getLayers();
      Array.from(layerRow.children).forEach(button => {
        button.className = layers[button.dataset.layer] ? 'radarActive' : '';
      });
    }
  }

  function buildControls() {
    const top = dom.byId('radarTop');
    if (!top) return;

    rangeRow = dom.el('div');
    rangeRow.id = 'radarRanges';
    rangeRow.style.display = 'flex';
    rangeRow.style.gap = '4px';
    store.RANGE_OPTIONS.forEach(meters => {
      const button = dom.el('button', '', meters >= 1000 ? '1 km' : String(meters));
      button.type = 'button';
      button.addEventListener('click', () => {
        store.setRange(meters);
        syncControls();
      });
      rangeRow.append(button);
    });

    layerRow = dom.el('div');
    layerRow.id = 'radarLayers';
    layerRow.style.display = 'flex';
    layerRow.style.gap = '4px';
    [
      { kind: 'wifi', label: 'Wi-Fi' },
      { kind: 'bt', label: 'Bluetooth' }
    ].forEach(layer => {
      const button = dom.el('button', '', layer.label);
      button.type = 'button';
      button.dataset.layer = layer.kind;
      button.addEventListener('click', () => {
        store.toggleLayer(layer.kind);
        syncControls();
      });
      layerRow.append(button);
    });

    count = dom.el('div');
    count.id = 'radarCount';

    top.append(rangeRow, layerRow, count);
    syncControls();
  }

  function init() {
    const panel = dom.byId('radar');
    if (!panel) return;

    stage = dom.byId('radarStage');
    svg = dom.byId('radarSvg');
    empty = dom.byId('radarEmpty');
    list = dom.byId('radarList');

    const legend = dom.byId('radarLegend');
    if (legend) legend.textContent = 'Phone forward is up. Rings show distance from you.';

    buildControls();
    render();

    store.onChange(() => {
      syncControls();
      render();
    });

    dom.loop('radar', RENDER_MS, render);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

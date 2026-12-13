(() => {
  'use strict';

  // Common network-card makers, keyed by the first 3 bytes of the address.
  // Anything not listed is reported as an unknown maker, never guessed.
  const MAKERS = {
    '000393': 'Apple',
    '000a95': 'Apple',
    '001b63': 'Apple',
    '001ec2': 'Apple',
    '002312': 'Apple',
    '002500': 'Apple',
    '0026bb': 'Apple',
    '3c0754': 'Apple',
    '5cf938': 'Apple',
    '787b8a': 'Apple',
    '8c8590': 'Apple',
    'a483e7': 'Apple',
    'd89695': 'Apple',
    'f01898': 'Apple',
    '001a11': 'Google',
    '3c5ab4': 'Google',
    '546009': 'Google',
    '94eb2c': 'Google',
    'f4f5d8': 'Google',
    '0012fb': 'Samsung',
    '001599': 'Samsung',
    '001632': 'Samsung',
    '5c0a5b': 'Samsung',
    '8c7712': 'Samsung',
    'd022be': 'Samsung',
    'e8508b': 'Samsung',
    '001d0f': 'TP-Link',
    '42a2b0': 'TP-Link',
    '50c7bf': 'TP-Link',
    'a42bb0': 'TP-Link',
    'c46e1f': 'TP-Link',
    'f4f26d': 'TP-Link',
    '00146c': 'Netgear',
    '001f33': 'Netgear',
    '204e7f': 'Netgear',
    'a040a0': 'Netgear',
    'c03f0e': 'Netgear',
    '240ac4': 'Espressif',
    '30aea4': 'Espressif',
    '3c71bf': 'Espressif',
    '840d8e': 'Espressif',
    '84f3eb': 'Espressif',
    'a4cf12': 'Espressif',
    'ac67b2': 'Espressif',
    'b4e62d': 'Espressif',
    'cc50e3': 'Espressif',
    'd8a01d': 'Espressif',
    '0050f2': 'Microsoft',
    '281878': 'Microsoft',
    '7c1e52': 'Microsoft',
    '00d04b': 'Roku',
    'b0a737': 'Roku',
    'd83134': 'Roku',
    '000c29': 'VMware',
    '0018dd': 'Silicondust',
    '001a79': 'Amazon',
    '74c246': 'Amazon',
    'f0272d': 'Amazon',
    '00e04c': 'Realtek',
    '001d7e': 'Cisco',
    '0026f2': 'Netgear',
    '9c3dcf': 'Netgear',
    '28c68e': 'Netgear'
  };

  // Bluetooth SIG company identifiers that appear in advertisements.
  const COMPANIES = {
    '1': 'Nokia',
    '2': 'Intel',
    '6': 'Microsoft',
    '15': 'Broadcom',
    '76': 'Apple',
    '89': 'Nordic Semiconductor',
    '117': 'Samsung',
    '224': 'Google'
  };

  const SERVICES = {
    '1800': 'generic access',
    '1801': 'generic attribute',
    '1809': 'thermometer',
    '180a': 'device info',
    '180d': 'heart rate',
    '180f': 'battery',
    '1812': 'keyboard/mouse',
    '181a': 'environmental',
    '181c': 'user data',
    '181b': 'body sensor',
    'fe59': 'Nordic update',
    'fe9f': 'Google Fast Pair',
    'feaa': 'Eddystone beacon',
    'fd6f': 'contact tracing',
    '1108': 'headset',
    '110a': 'audio source',
    '110b': 'audio sink',
    '111e': 'hands-free'
  };

  const BLUETOOTH_KINDS = {
    0: 'misc device',
    1: 'computer',
    2: 'phone',
    3: 'network device',
    4: 'audio device',
    5: 'peripheral',
    6: 'imaging device',
    7: 'wearable',
    8: 'toy',
    9: 'health device'
  };

  const WIFI_COLOR = '#39D353';
  const BT_COLOR = '#0082FC';
  const TARGET_TTL_MS = 60000;

  const state = {
    view: 'map',
    filters: { wifi: true, bt: true },
    items: new Map(),
    notes: new Map()
  };

  function finite(value) {
    if (value === null || value === undefined || value === '') return false;
    return Number.isFinite(Number(value));
  }

  function text(value) {
    return String(value == null ? '' : value).trim();
  }

  function makerFromAddress(address) {
    const hex = text(address).replace(/[^0-9a-f]/gi, '').toLowerCase();
    if (hex.length < 6) return '';
    return MAKERS[hex.slice(0, 6)] || '';
  }

  function securityFromCapabilities(value) {
    const raw = text(value).toUpperCase();
    if (!raw) return 'lock unknown';
    if (raw.includes('WPA3')) return 'WPA3';
    if (raw.includes('WPA2') || raw.includes('RSN')) return 'WPA2';
    if (raw.includes('WPA')) return 'WPA';
    if (raw.includes('WEP')) return 'WEP';
    if (raw.includes('ESS')) return 'open';
    return 'lock unknown';
  }

  function bandFromFrequency(frequency) {
    if (!finite(frequency)) return null;
    const mhz = Number(frequency);
    if (mhz <= 0) return null;
    if (mhz < 2500) return '2.4 GHz';
    if (mhz < 5925) return '5 GHz';
    return '6 GHz';
  }

  function channelFromFrequency(frequency) {
    if (!finite(frequency)) return null;
    const mhz = Number(frequency);
    if (mhz === 2484) return 14;
    if (mhz >= 2400 && mhz < 2500) return Math.round((mhz - 2407) / 5);
    if (mhz >= 4900 && mhz < 5925) return Math.round((mhz - 5000) / 5);
    if (mhz >= 5925) return Math.round((mhz - 5950) / 5);
    return null;
  }

  function signalWord(rssi) {
    if (!finite(rssi)) return '';
    const value = Number(rssi);
    if (value >= -60) return 'strong';
    if (value >= -75) return 'fair';
    return 'weak';
  }

  function servicesFromUuids(uuids) {
    const rows = Array.isArray(uuids) ? uuids : [];
    const tags = [];
    rows.forEach(uuid => {
      const hex = text(uuid).replace(/[^0-9a-f]/gi, '').toLowerCase();
      if (!hex) return;
      const short = hex.length >= 32 ? hex.slice(4, 8) : hex.slice(0, 4);
      const name = SERVICES[short];
      if (name && !tags.includes(name)) tags.push(name);
    });
    return tags;
  }

  function companyFromData(manufacturerData) {
    if (!manufacturerData || typeof manufacturerData !== 'object') return '';
    const names = [];
    Object.keys(manufacturerData).forEach(key => {
      const name = COMPANIES[String(Number(key))];
      if (name && !names.includes(name)) names.push(name);
    });
    return names.join(', ');
  }

  function detectWifi(value) {
    const rows = Array.isArray(value) ? value : [];
    rows.forEach(item => {
      if (!item) return;
      const id = text(item.bssid);
      if (!id) return;
      const key = 'wifi:' + id;
      const name = text(item.ssid) || 'Hidden network';
      const security = securityFromCapabilities(item.capabilities);
      const band = bandFromFrequency(item.frequency);
      const channel = channelFromFrequency(item.frequency);
      const maker = makerFromAddress(id);

      const details = [];
      if (band && channel != null) details.push(`${band} ch ${channel}`);
      details.push(security);
      if (text(item.capabilities).toUpperCase().includes('WPS')) details.push('WPS');

      state.items.set(key, {
        key,
        kind: 'wifi',
        color: WIFI_COLOR,
        title: name,
        subtitle: maker ? `${maker} · ${details.join(' · ')}` : details.join(' · '),
        address: id,
        rssi: finite(item.rssi) ? Number(item.rssi) : null,
        seenAt: Date.now()
      });
    });
  }

  function detectBluetooth(value) {
    const rows = Array.isArray(value) ? value : [];
    rows.forEach(item => {
      if (!item) return;
      if (Object.prototype.hasOwnProperty.call(item, '__status')) {
        state.notes.set('bluetooth', text(item.__status));
        return;
      }
      const id = text(item.address);
      if (!id) return;
      const key = 'bt:' + id;
      const name = text(item.name) || 'Unnamed device';
      const kind = BLUETOOTH_KINDS[Number(item.majorDeviceClass)];
      const addressMaker = makerFromAddress(id);
      const company = companyFromData(item.manufacturerData);
      const maker = addressMaker || company;
      const services = servicesFromUuids(item.serviceUuids);
      const details = [];
      if (kind) details.push(kind);
      if (item.bonded) details.push('paired');
      if (services.length) details.push(services.slice(0, 2).join(', '));

      state.items.set(key, {
        key,
        kind: 'bt',
        color: BT_COLOR,
        title: name,
        subtitle: maker ? `${maker} · ${details.join(' · ')}` : details.join(' · '),
        address: id,
        rssi: finite(item.rssi) ? Number(item.rssi) : null,
        seenAt: Date.now()
      });
    });
  }

  const tricorder = window.Tricorder || (window.Tricorder = {});
  const previous = {
    onWifiScan: tricorder.onWifiScan,
    onBluetoothScan: tricorder.onBluetoothScan,
    onSensorAvailability: tricorder.onSensorAvailability
  };

  tricorder.onWifiScan = function () {
    if (typeof previous.onWifiScan === 'function') previous.onWifiScan.apply(this, arguments);
    detectWifi(arguments[0]);
  };

  tricorder.onBluetoothScan = function () {
    if (typeof previous.onBluetoothScan === 'function') previous.onBluetoothScan.apply(this, arguments);
    detectBluetooth(arguments[0]);
  };

  // Native side explains when a radio gives nothing: off, no permission, scan failed.
  tricorder.onSensorAvailability = function () {
    if (typeof previous.onSensorAvailability === 'function') {
      previous.onSensorAvailability.apply(this, arguments);
    }
    const sensor = text(arguments[0]);
    if (!sensor) return;
    state.notes.set(sensor, text(arguments[1]));
  };

  function prune() {
    const now = Date.now();
    state.items.forEach((item, key) => {
      if (now - item.seenAt > TARGET_TTL_MS) state.items.delete(key);
    });
  }

  // Native notes read either "Bluetooth off" or "permission unavailable".
  function bluetoothNote() {
    const note = text(state.notes.get('bluetooth'));
    if (!note) return '';
    return /^bluetooth/i.test(note) ? note : `Bluetooth ${note}`;
  }

  function counts() {
    let wifi = 0;
    let bt = 0;
    state.items.forEach(item => {
      if (item.kind === 'wifi') wifi += 1;
      else bt += 1;
    });
    return { wifi, bt };
  }

  function render() {
    const panel = document.getElementById('detector');
    if (!panel || panel.hidden) return;

    prune();
    const list = document.getElementById('detectorList');
    const summary = document.getElementById('detectorCount');
    if (!list) return;

    const shown = Array.from(state.items.values())
      .filter(item => state.filters[item.kind])
      .sort((a, b) => (b.rssi == null ? -999 : b.rssi) - (a.rssi == null ? -999 : a.rssi));

    const totals = counts();
    const btNote = totals.bt === 0 ? bluetoothNote() : '';
    if (summary) {
      summary.textContent = `${totals.wifi} Wi-Fi · ${totals.bt} Bluetooth` +
        (btNote ? ` · ${btNote}` : '');
    }

    list.textContent = '';

    if (!shown.length) {
      const empty = document.createElement('div');
      empty.className = 'detEmpty';
      empty.textContent = totals.bt === 0 && btNote
        ? `Nothing detected yet. ${btNote}.`
        : 'Nothing detected yet. Wi-Fi and Bluetooth scan while this view is open.';
      list.append(empty);
      return;
    }

    const modes = window.Tricorder && window.Tricorder.detectorModes;

    shown.forEach(item => {
      const mode = modes ? modes.modeOf(item.key) : 'normal';
      const card = document.createElement('div');
      card.className = 'detCard' +
        (mode === 'mute' ? ' detMuted' : mode === 'solo' ? ' detSolo' : '');
      card.dataset.key = item.key;
      card.setAttribute('role', 'button');
      card.setAttribute('aria-label', `${item.title}: ${mode}`);

      // One tap moves the row on: mute, then solo, then normal.
      if (modes) {
        card.addEventListener('click', () => {
          modes.nextMode(item.key);
          render();
        });
      }

      const dot = document.createElement('span');
      dot.className = 'detDot';
      dot.style.background = item.color;

      const body = document.createElement('div');
      body.className = 'detBody';

      const title = document.createElement('div');
      title.className = 'detTitle';
      title.textContent = item.title;

      const subtitle = document.createElement('div');
      subtitle.className = 'detSub';
      subtitle.textContent = item.subtitle || 'no details';

      const meta = document.createElement('div');
      meta.className = 'detMeta';
      const parts = [];
      if (item.rssi != null) parts.push(`${item.rssi} dBm`);
      const word = signalWord(item.rssi);
      if (word) parts.push(word);
      parts.push(item.address);
      meta.textContent = parts.join(' · ');

      const badge = document.createElement('span');
      badge.className = 'detMode';
      badge.textContent = mode === 'normal' ? '' : mode;

      body.append(title, subtitle, meta);
      card.append(dot, body, badge);

      list.append(card);
    });
  }

  function syncFilters() {
    const bar = document.getElementById('detectorFilters');
    if (!bar) return;
    Array.from(bar.children).forEach(button => {
      const kind = button.dataset.filter;
      button.className = state.filters[kind] ? 'detActive' : '';
    });
  }

  function showView(name) {
    state.view = name;
    const radar = document.getElementById('radar');
    const detector = document.getElementById('detector');
    if (radar) radar.hidden = name !== 'radar';
    if (detector) detector.hidden = name !== 'detector';

    // The long sensor text list belongs to the map screen only.
    const hud = document.getElementById('hud');
    if (hud) hud.classList.toggle('hudQuiet', name !== 'map');

    const bar = document.getElementById('viewBar');
    if (bar) {
      Array.from(bar.children).forEach(button => {
        button.className = button.dataset.view === name ? 'viewActive' : '';
      });
    }
    if (name === 'detector') render();
    window.dispatchEvent(new window.CustomEvent('tricorder:view', { detail: name }));
  }

  function buildControls(doc) {
    const bar = doc.getElementById('viewBar');
    if (bar) {
      Array.from(bar.children).forEach(button => {
        button.addEventListener('click', () => showView(button.dataset.view));
      });
    }

    const filters = doc.getElementById('detectorFilters');
    if (filters) {
      [
        { kind: 'wifi', label: 'Wi-Fi' },
        { kind: 'bt', label: 'Bluetooth' }
      ].forEach(layer => {
        const button = doc.createElement('button');
        button.type = 'button';
        button.dataset.filter = layer.kind;
        button.textContent = layer.label;
        button.addEventListener('click', () => {
          state.filters[layer.kind] = !state.filters[layer.kind];
          syncFilters();
          render();
        });
        filters.append(button);
      });
    }

    // The three-way tap is invisible, so the row of controls says what it does.
    const top = doc.getElementById('detectorTop');
    if (top) {
      const hint = doc.createElement('div');
      hint.id = 'detectorHint';
      hint.textContent = 'Touch a row: mute, then solo, then normal.';
      top.append(hint);
    }

    syncFilters();
  }

  function init() {
    const panel = document.getElementById('detector');
    const bar = document.getElementById('viewBar');
    if (!panel || !bar) return;

    buildControls(document);
    showView('map');

    let lastRender = 0;
    const tick = () => {
      const now = performance.now();
      if (now - lastRender > 500) {
        lastRender = now;
        render();
      }
      window.requestAnimationFrame(tick);
    };
    window.requestAnimationFrame(tick);
  }

  window.TricorderViews = { show: showView };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

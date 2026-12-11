(() => {
  const cfg = window.MVTS_CONFIG || {
    vehicleApiBase: 'http://localhost:3001',
    trafficLightApiBase: 'http://localhost:3002',
    congestionApiBase: 'http://localhost:3003',
    congestionWsUrl: 'ws://localhost:3003/ws',
    managerialViewerUrl: 'http://localhost:4200'
  };
  document.getElementById('link-managerial').href = cfg.managerialViewerUrl;

  const state = {
    nodes: [],
    roads: [],
    vehicles: new Map(),
    trafficLights: new Map(),
    activeCongestions: new Map(),
    traces: [],
    protocolCounts: { MQTT: 0, TCP: 0, gRPC: 0, WebSocket: 0, REST: 0 },
    selectedLightId: null,
    selectedVehicleId: null,
    showAllAlerts: false,
    ws: null
  };
  const COLOR_NAMES = { GREEN: 'Verde', YELLOW: 'Amarillo', RED: 'Rojo' };
  const STATUS_NAMES = {
    MOVING: 'En ruta', WAITING_LIGHT: 'En espera', CONGESTED: 'Demorado',
    LOADING: 'Cargando', UNLOADING: 'Descargando', OFFLINE: 'Sin señal'
  };
  const SEVERITY_NAMES = { CRITICAL: 'Crítica', HIGH: 'Alta', MEDIUM: 'Media', LOW: 'Baja' };
  const mapLayers = { routes: null, places: null, vehicles: null, lights: null, alerts: null };
  const markers = { vehicles: new Map(), lights: new Map() };
  let map = null;
  let mineBounds = null;
  let hasTiles = false;
  let tileErrors = 0;
  let confirmingLight = false;
  let disposed = false;
  let reconnectTimer;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  }

  function showToast(message) {
    const toast = element('div', 'toast', message);
    document.getElementById('toast-container').appendChild(toast);
    setTimeout(() => toast.remove(), 4800);
  }

  function updateClock() {
    document.getElementById('last-update').textContent =
      `Actualizado ${new Date().toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' })}`;
  }

  function setWsStatus(mode, text) {
    document.getElementById('ws-status').className = `live-state is-${mode}`;
    document.getElementById('ws-status-text').textContent = text;
  }

  function locationOf(item) {
    const coordinates = item?.coordinates;
    // La topología X/Y es ficticia. La proyectamos visualmente sobre un
    // distrito minero, sin presentar la lat/lon simulada del backend como GPS real.
    const x = Number(coordinates?.x);
    const y = Number(coordinates?.y);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      return [30.966 - y * 0.000018, -110.342 + x * 0.000021];
    }
    const latitude = Number(coordinates?.latitude);
    const longitude = Number(coordinates?.longitude);
    return Number.isFinite(latitude) && Number.isFinite(longitude) ? [latitude, longitude] : null;
  }

  function pin(className, symbol, size = [34, 34]) {
    const node = element('div', `map-pin ${className}`);
    node.appendChild(element('span', '', symbol));
    return L.divIcon({ html: node, className: '', iconSize: size, iconAnchor: [size[0] / 2, size[1] / 2] });
  }

  function initMap() {
    if (typeof L === 'undefined') {
      document.getElementById('map-tile-warning').textContent =
        'El visor cartográfico no pudo iniciarse. Actualiza la página.';
      document.getElementById('map-tile-warning').hidden = false;
      return;
    }
    map = L.map('mine-map', {
      zoomControl: false, minZoom: 12, maxZoom: 18, scrollWheelZoom: false
    }).setView([30.960, -110.333], 14);
    L.control.zoom({ position: 'bottomleft' }).addTo(map);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 18,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      crossOrigin: true
    }).on('tileload', () => {
      hasTiles = true;
      document.getElementById('map-tile-warning').hidden = true;
    }).on('tileerror', () => {
      if (!hasTiles && ++tileErrors >= 3) {
        document.getElementById('map-tile-warning').hidden = false;
        document.getElementById('mine-map').classList.add('tile-fallback');
      }
    }).addTo(map);
    for (const key of Object.keys(mapLayers)) mapLayers[key] = L.layerGroup().addTo(map);
  }

  function renderTopology() {
    if (!map) return;
    mapLayers.routes.clearLayers();
    mapLayers.places.clearLayers();
    const nodes = new Map(state.nodes.map((n) => [n.id, n]));
    const points = state.nodes.map(locationOf).filter(Boolean);
    if (points.length) {
      mineBounds = L.latLngBounds(points).pad(0.24);
      map.fitBounds(mineBounds, { padding: [35, 35], maxZoom: 15, animate: false });
    }
    for (const road of state.roads) {
      const from = locationOf(nodes.get(road.from));
      const to = locationOf(nodes.get(road.to));
      if (!from || !to) continue;
      L.polyline([from, to], { color: '#fcf8eb', weight: 9, opacity: 0.95, interactive: false }).addTo(mapLayers.routes);
      L.polyline([from, to], { color: '#a37a58', weight: 3, opacity: 0.8, dashArray: '8 7', interactive: false }).addTo(mapLayers.routes);
    }
    for (const node of state.nodes) {
      if (node.type === 'INTERSECTION') continue;
      const point = locationOf(node);
      if (!point) continue;
      const label = element('div', 'map-place', node.zone);
      const icon = L.divIcon({ html: label, className: '', iconSize: [0, 0], iconAnchor: [0, 0] });
      L.marker(point, { icon, interactive: false, keyboard: false, zIndexOffset: -100 }).addTo(mapLayers.places);
    }
  }

  function selectItem(kind, id, panTo = false) {
    state.selectedVehicleId = kind === 'vehicle' ? id : null;
    state.selectedLightId = kind === 'light' ? id : null;
    const item = (kind === 'vehicle' ? state.vehicles : state.trafficLights).get(id);
    const point = locationOf(item);
    if (panTo && map && point) map.panTo(point);
    renderMarkers();
    renderLists();
    renderInspector();
  }

  function renderMarkers() {
    if (!map) return;
    for (const vehicle of state.vehicles.values()) {
      const point = locationOf(vehicle);
      if (!point) continue;
      const status = vehicle.status === 'CONGESTED' ? 'is-congested' :
        vehicle.status === 'WAITING_LIGHT' ? 'is-stopped' : '';
      const selected = state.selectedVehicleId === vehicle.id ? 'is-selected' : '';
      const style = `is-truck ${status} ${selected}`;
      let marker = markers.vehicles.get(vehicle.id);
      if (!marker) {
        marker = L.marker(point, { icon: pin(style, '↗'), title: vehicle.id, keyboard: true })
          .on('click', () => selectItem('vehicle', vehicle.id)).addTo(mapLayers.vehicles);
        marker.mvtsStyle = style;
        markers.vehicles.set(vehicle.id, marker);
      } else {
        marker.setLatLng(point);
        if (marker.mvtsStyle !== style) {
          marker.setIcon(pin(style, '↗'));
          marker.mvtsStyle = style;
        }
      }
    }
    for (const light of state.trafficLights.values()) {
      const point = locationOf(light);
      if (!point) continue;
      const color = !light.connected ? 'is-offline' : `is-${light.color.toLowerCase()}`;
      const selected = state.selectedLightId === light.id ? 'is-selected' : '';
      const style = `is-light ${color} ${selected}`;
      let marker = markers.lights.get(light.id);
      if (!marker) {
        marker = L.marker(point, {
          icon: pin(style, '●', [29, 29]), title: `${light.id} · ${light.zone}`,
          keyboard: true, zIndexOffset: 100
        }).on('click', () => selectItem('light', light.id)).addTo(mapLayers.lights);
        marker.mvtsStyle = style;
        markers.lights.set(light.id, marker);
      } else {
        marker.setLatLng(point);
        if (marker.mvtsStyle !== style) {
          marker.setIcon(pin(style, '●', [29, 29]));
          marker.mvtsStyle = style;
        }
      }
    }
    for (const [id, marker] of markers.vehicles) {
      if (!state.vehicles.has(id)) {
        mapLayers.vehicles.removeLayer(marker);
        markers.vehicles.delete(id);
      }
    }
    for (const [id, marker] of markers.lights) {
      if (!state.trafficLights.has(id)) {
        mapLayers.lights.removeLayer(marker);
        markers.lights.delete(id);
      }
    }
  }

  function renderAlertMarkers() {
    if (!map) return;
    mapLayers.alerts.clearLayers();
    const locations = new Set();
    for (const alert of state.activeCongestions.values()) {
      const key = alert.trafficLightId || alert.zone;
      if (locations.has(key)) continue;
      locations.add(key);
      const place = state.trafficLights.get(alert.trafficLightId) ||
        state.nodes.find((node) => node.zone === alert.zone);
      const point = locationOf(place);
      if (!point) continue;
      L.circle(point, { radius: 85, color: '#ac5140', weight: 1.5, fillColor: '#e7aa93', fillOpacity: 0.18, interactive: false }).addTo(mapLayers.alerts);
      const badge = element('div', 'map-alert', '!');
      L.marker(point, {
        icon: L.divIcon({ html: badge, className: '', iconSize: [24, 24], iconAnchor: [12, 45] }),
        title: `Congestión en ${alert.zone}`
      }).on('click', () => {
        if (alert.trafficLightId && state.trafficLights.has(alert.trafficLightId)) {
          selectItem('light', alert.trafficLightId);
        }
      }).addTo(mapLayers.alerts);
    }
  }

  function renderStats() {
    const vehicles = [...state.vehicles.values()];
    const lights = [...state.trafficLights.values()];
    document.getElementById('kpi-vehicles').textContent = vehicles.filter((v) => v.status !== 'OFFLINE').length;
    document.getElementById('kpi-lights').textContent = `${lights.filter((l) => l.connected).length}/${lights.length || 5}`;
    document.getElementById('kpi-congestions').textContent = state.activeCongestions.size;
    document.getElementById('vehicle-count').textContent = vehicles.length;
    document.getElementById('light-count').textContent = lights.length;
    updateClock();
  }

  function renderAlerts() {
    const container = document.getElementById('congestions-list');
    container.replaceChildren();
    const alerts = [...state.activeCongestions.values()];
    document.getElementById('alert-count').textContent = alerts.length ? `${alerts.length} ACTIVAS` : 'TODO EN ORDEN';
    const more = document.getElementById('alerts-more');
    more.hidden = alerts.length <= 2;
    more.textContent = state.showAllAlerts ? 'Mostrar menos' : `Ver las ${alerts.length} alertas`;
    if (!alerts.length) {
      container.appendChild(element('p', 'empty-state is-good', 'Sin congestiones activas. La operación fluye con normalidad.'));
      return;
    }
    for (const alert of (state.showAllAlerts ? alerts : alerts.slice(0, 2))) {
      const card = element('article', `alert-card ${alert.severity === 'CRITICAL' ? 'is-critical' : ''}`);
      const head = element('div', 'alert-card-head');
      head.appendChild(element('span', '', alert.zone));
      head.appendChild(element('span', '', SEVERITY_NAMES[alert.severity] || 'Alerta'));
      card.appendChild(head);
      card.appendChild(element('p', '', alert.conditions?.primaryCause || 'Tránsito detenido en esta zona.'));
      if (alert.trafficLightId && state.trafficLights.has(alert.trafficLightId)) {
        const action = element('button', '', `Ver semáforo ${alert.trafficLightId} →`);
        action.type = 'button';
        action.dataset.selectLight = alert.trafficLightId;
        card.appendChild(action);
      }
      container.appendChild(card);
    }
  }

  function renderLists() {
    const fleet = document.getElementById('vehicles-list');
    fleet.replaceChildren();
    for (const vehicle of [...state.vehicles.values()].sort((a, b) => a.id.localeCompare(b.id))) {
      const row = element('button', `item-row ${state.selectedVehicleId === vehicle.id ? 'is-selected' : ''}`);
      row.type = 'button';
      row.dataset.selectVehicle = vehicle.id;
      row.appendChild(element('span', 'item-symbol', '↗'));
      const title = element('span');
      title.appendChild(element('strong', '', vehicle.id));
      title.appendChild(element('small', '', vehicle.currentZone || 'En ruta'));
      row.appendChild(title);
      row.appendChild(element('span', 'item-end', `${Math.round(vehicle.speedKmh || 0)} km/h`));
      fleet.appendChild(row);
    }
    if (!fleet.childElementCount) fleet.appendChild(element('p', 'empty-state', 'Esperando posiciones de camiones…'));

    const lights = document.getElementById('traffic-lights-list');
    lights.replaceChildren();
    for (const light of [...state.trafficLights.values()].sort((a, b) => a.id.localeCompare(b.id))) {
      const row = element('button', `item-row ${state.selectedLightId === light.id ? 'is-selected' : ''}`);
      row.type = 'button';
      row.dataset.selectLight = light.id;
      row.appendChild(element('span', 'item-symbol is-light', '●'));
      const title = element('span');
      title.appendChild(element('strong', '', light.id));
      title.appendChild(element('small', '', light.zone));
      row.appendChild(title);
      const color = light.connected ? (COLOR_NAMES[light.color] || light.color) : 'Sin señal';
      row.appendChild(element('span', `item-end ${light.connected ? `is-${light.color.toLowerCase()}` : 'is-muted'}`, color));
      lights.appendChild(row);
    }
    if (!lights.childElementCount) lights.appendChild(element('p', 'empty-state', 'Esperando semáforos…'));
  }

  function renderInspector() {
    const inspector = document.getElementById('map-inspector');
    inspector.replaceChildren();
    const light = state.trafficLights.get(state.selectedLightId);
    if (light) {
      inspector.appendChild(element('div', 'inspector-label', 'SEMÁFORO SELECCIONADO'));
      inspector.appendChild(element('h3', 'inspector-title', `${light.id} · ${light.zone}`));
      const facts = element('div', 'inspector-facts');
      for (const fact of [
        `Señal: ${COLOR_NAMES[light.color] || light.color}`,
        light.connected ? 'Conectado' : 'Sin conexión',
        light.controlMode === 'AUTO' ? 'Ciclo automático' : 'Control manual'
      ]) facts.appendChild(element('span', '', fact));
      inspector.appendChild(facts);
      const actions = element('div', 'inspector-actions');
      actions.appendChild(element('p', '', light.connected ? 'Cambiar señal' : 'No se pueden enviar órdenes sin conexión.'));
      const buttons = element('div', 'light-actions');
      for (const [color, label] of [['GREEN', 'Verde'], ['YELLOW', 'Amarillo'], ['RED', 'Rojo']]) {
        const button = element('button', `signal-action ${light.color === color && light.controlMode === 'MANUAL' ? 'is-current' : ''}`, label);
        button.type = 'button';
        button.disabled = !light.connected;
        button.dataset.cmd = `${light.id}|${color}|MANUAL`;
        buttons.appendChild(button);
      }
      const automatic = element('button', `signal-action ${light.controlMode === 'AUTO' ? 'is-current' : ''}`, 'Automático');
      automatic.type = 'button';
      automatic.disabled = !light.connected;
      automatic.dataset.cmd = `${light.id}|${light.color}|AUTO`;
      buttons.appendChild(automatic);
      actions.appendChild(buttons);
      inspector.appendChild(actions);
      return;
    }
    const vehicle = state.vehicles.get(state.selectedVehicleId);
    if (vehicle) {
      inspector.appendChild(element('div', 'inspector-label', 'CAMIÓN SELECCIONADO'));
      inspector.appendChild(element('h3', 'inspector-title', `${vehicle.id} · ${vehicle.currentZone || 'En ruta'}`));
      const facts = element('div', 'inspector-facts');
      for (const fact of [
        STATUS_NAMES[vehicle.status] || 'En ruta',
        `${Math.round(vehicle.speedKmh || 0)} km/h`,
        vehicle.currentLoadTons > 0 ? `${vehicle.currentLoadTons} t · ${vehicle.materialType}` : 'Sin carga'
      ]) facts.appendChild(element('span', '', fact));
      inspector.appendChild(facts);
      return;
    }
    const idle = element('div', 'inspector-idle');
    idle.appendChild(element('span', 'inspector-icon', '⌖'));
    idle.appendChild(element('span', '', 'Selecciona un punto en el mapa para ver detalles y tomar acción.'));
    inspector.appendChild(idle);
  }

  function renderTraces() {
    for (const [name, value] of Object.entries(state.protocolCounts)) {
      document.getElementById(`cnt-${name}`).textContent = value;
    }
    const feed = document.getElementById('protocol-feed');
    feed.replaceChildren();
    for (const trace of state.traces.slice(0, 8)) {
      const row = element('div', 'trace-row');
      row.appendChild(element('b', '', `${trace.protocol} · `));
      row.appendChild(document.createTextNode(trace.summary || 'Mensaje recibido'));
      feed.appendChild(row);
    }
  }

  function renderAll() {
    renderMarkers();
    renderAlertMarkers();
    renderStats();
    renderAlerts();
    renderLists();
    renderInspector();
    renderTraces();
  }

  function handleWsMessage(message) {
    if (!message || !message.type || !message.payload) return;
    const payload = message.payload;
    switch (message.type) {
      case 'SNAPSHOT':
        state.nodes = payload.nodes || [];
        state.roads = payload.roads || [];
        state.vehicles.clear();
        for (const vehicle of payload.vehicles || []) state.vehicles.set(vehicle.id, vehicle);
        state.trafficLights.clear();
        for (const light of payload.trafficLights || []) state.trafficLights.set(light.id, light);
        state.activeCongestions.clear();
        for (const alert of payload.activeCongestions || []) state.activeCongestions.set(alert.id, alert);
        state.traces = payload.recentTraces || [];
        renderTopology();
        renderAll();
        break;
      case 'VEHICLE_UPDATE':
        state.vehicles.set(payload.id, payload);
        renderMarkers(); renderLists(); renderStats();
        if (state.selectedVehicleId === payload.id) renderInspector();
        break;
      case 'TRAFFIC_LIGHT_UPDATE':
        state.trafficLights.set(payload.id, payload);
        renderMarkers(); renderLists(); renderStats();
        if (state.selectedLightId === payload.id) renderInspector();
        break;
      case 'CONGESTION_ALERT':
        if (!state.activeCongestions.has(payload.id)) showToast(`Congestión en ${payload.zone}. Revisa el mapa.`);
        state.activeCongestions.set(payload.id, payload);
        renderAlertMarkers(); renderAlerts(); renderStats();
        break;
      case 'CONGESTION_RESOLVED':
        state.activeCongestions.delete(payload.id);
        renderAlertMarkers(); renderAlerts(); renderStats();
        break;
      case 'DELIVERY_RECORDED':
        showToast(`Entrega registrada: ${payload.vehicleId} · ${payload.quantityTons} t`);
        break;
      case 'PROTOCOL_TRACE':
        if (state.protocolCounts[payload.protocol] !== undefined) state.protocolCounts[payload.protocol] += 1;
        state.traces.unshift(payload);
        state.traces.length = Math.min(state.traces.length, 30);
        renderTraces();
        break;
      case 'COMMAND_RESULT':
        showToast(payload.message || 'Respuesta recibida del controlador.');
        break;
    }
  }

  function connectWebSocket() {
    if (disposed) return;
    if (MVTSAuth.required && !MVTSAuth.wsProtocols()) return MVTSAuth.logout();
    setWsStatus('connecting', 'Conectando…');
    const ws = new WebSocket(cfg.congestionWsUrl, MVTSAuth.wsProtocols());
    state.ws = ws;
    ws.addEventListener('open', () => {
      setWsStatus('connected', 'Operación en vivo');
      state.protocolCounts.WebSocket++;
      renderTraces();
    });
    ws.addEventListener('message', (event) => {
      try {
        handleWsMessage(JSON.parse(event.data));
        state.protocolCounts.WebSocket++;
      } catch (error) {
        console.warn('Mensaje no procesable:', error);
      }
    });
    ws.addEventListener('close', () => {
      if (disposed) return;
      setWsStatus('disconnected', 'Reconectando…');
      reconnectTimer = setTimeout(connectWebSocket, 2200);
    });
    ws.addEventListener('error', () => ws.close());
  }

  function confirmTrafficLightCommand(light, color, controlMode) {
    const dialog = document.getElementById('confirm-light-dialog');
    const action = controlMode === 'AUTO'
      ? 'restablecer el ciclo automático'
      : `cambiar a ${(COLOR_NAMES[color] || color).toLowerCase()}`;
    document.getElementById('confirm-light-detail').textContent =
      `Semáforo ${light.id} (${light.zone}). Estado actual: ${(COLOR_NAMES[light.color] || light.color).toLowerCase()}. Acción: ${action}.`;
    dialog.returnValue = 'cancel';
    return new Promise((resolve) => {
      dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
      dialog.showModal();
    });
  }

  async function sendTrafficLightCommand(trafficLightId, color, controlMode = 'MANUAL') {
    if (confirmingLight) return;
    const light = state.trafficLights.get(trafficLightId);
    if (!light || !light.connected) {
      showToast(`No se puede enviar la orden: ${trafficLightId} está desconectado.`);
      return;
    }
    confirmingLight = true;
    try {
      if (!await confirmTrafficLightCommand(light, color, controlMode)) return;
      if (!state.trafficLights.get(trafficLightId)?.connected) {
        showToast(`No se envió la orden: ${trafficLightId} se desconectó.`);
        return;
      }
      await dispatchTrafficLightCommand(trafficLightId, color, controlMode);
    } finally {
      confirmingLight = false;
    }
  }

  async function dispatchTrafficLightCommand(trafficLightId, color, controlMode) {
    const reason = controlMode === 'AUTO'
      ? 'Restablecimiento a ciclo automático desde el Centro de Control'
      : `Orden manual a ${color} desde el Centro de Control`;
    if (document.getElementById('command-channel').value === 'WS_GRPC' &&
      state.ws?.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify({
        type: 'OVERRIDE_TRAFFIC_LIGHT',
        payload: { trafficLightId, targetColor: color, controlMode, reason }
      }));
      showToast(`Orden enviada a ${trafficLightId}. Esperando confirmación…`);
      return;
    }
    try {
      const endpoint = controlMode === 'AUTO' ? 'mode' : 'state';
      const body = controlMode === 'AUTO'
        ? { controlMode: 'AUTO', reason }
        : { color, controlMode: 'MANUAL', reason };
      const response = await MVTSAuth.fetch(
        `${cfg.trafficLightApiBase}/api/traffic-lights/${encodeURIComponent(trafficLightId)}/${endpoint}`,
        { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      );
      const result = await response.json();
      state.protocolCounts.REST++;
      renderTraces();
      showToast(response.ok
        ? result.message || `Orden confirmada en ${trafficLightId}.`
        : `No se aplicó el cambio: ${result.error || 'Intenta de nuevo.'}`);
    } catch (error) {
      showToast(`No se pudo contactar al controlador: ${error.message}`);
    }
  }

  async function syncFromRest() {
    try {
      const [fleet, lights] = await Promise.all([
        MVTSAuth.fetch(`${cfg.vehicleApiBase}/api/vehicles`),
        MVTSAuth.fetch(`${cfg.trafficLightApiBase}/api/traffic-lights`)
      ]);
      if (!fleet.ok || !lights.ok) throw new Error('Respuesta no disponible');
      for (const vehicle of (await fleet.json()).vehicles || []) state.vehicles.set(vehicle.id, vehicle);
      for (const light of (await lights.json()).trafficLights || []) state.trafficLights.set(light.id, light);
      state.protocolCounts.REST += 2;
      renderAll();
      showToast('Posiciones y señales actualizadas.');
    } catch (error) {
      showToast(`No fue posible actualizar: ${error.message}`);
    }
  }

  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-cmd],[data-select-vehicle],[data-select-light]') : null;
    if (!target) return;
    if (target.dataset.cmd) {
      const [id, color, mode] = target.dataset.cmd.split('|');
      void sendTrafficLightCommand(id, color, mode);
    } else if (target.dataset.selectVehicle) {
      selectItem('vehicle', target.dataset.selectVehicle, true);
    } else if (target.dataset.selectLight) {
      selectItem('light', target.dataset.selectLight, true);
    }
  });
  document.querySelectorAll('.view-tab').forEach((tab) => tab.addEventListener('click', () => {
    const vehicles = tab.dataset.tab === 'vehicles';
    document.getElementById('vehicles-list').hidden = !vehicles;
    document.getElementById('traffic-lights-list').hidden = vehicles;
    document.querySelectorAll('.view-tab').forEach((button) => {
      const selected = button === tab;
      button.classList.toggle('is-active', selected);
      button.setAttribute('aria-selected', String(selected));
    });
  }));
  document.getElementById('alerts-more').addEventListener('click', () => {
    state.showAllAlerts = !state.showAllAlerts;
    renderAlerts();
  });
  document.getElementById('btn-refresh-rest').addEventListener('click', syncFromRest);
  document.getElementById('btn-center-map').addEventListener('click', () => {
    if (map && mineBounds) map.fitBounds(mineBounds, { padding: [35, 35], maxZoom: 15 });
  });
  window.addEventListener('pagehide', () => {
    disposed = true;
    clearTimeout(reconnectTimer);
    state.ws?.close();
    map?.remove();
  });
  MVTSAuth.ready.then(() => {
    initMap();
    connectWebSocket();
  });
})();

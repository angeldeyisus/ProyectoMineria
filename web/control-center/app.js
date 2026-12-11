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
    recentDeliveries: [],
    traces: [],
    protocolCounts: { MQTT: 0, TCP: 0, gRPC: 0, WebSocket: 0, REST: 0 },
    selectedLightId: null,
    selectedVehicleId: null,
    bannerDismissedId: null,
    ws: null
  };

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const COLOR_NAMES = { GREEN: 'verde', YELLOW: 'amarillo', RED: 'rojo' };
  let confirmingLight = false;

  function el(tag, attrs = {}) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, String(v));
    }
    return node;
  }

  function showToast(message) {
    const container = document.getElementById('toast-container');
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => toast.remove(), 4200);
  }

  function setWsStatus(mode, text) {
    const pill = document.getElementById('ws-status');
    pill.className = `status-pill status-${mode}`;
    document.getElementById('ws-status-text').textContent = text;
  }

  // Conexión WebSocket con reconexión automática exponencial
  function connectWebSocket() {
    if (MVTSAuth.required && !MVTSAuth.wsProtocols()) {
      MVTSAuth.logout(); // sesión expirada
      return;
    }
    setWsStatus('connecting', 'Conectando al monitoreo...');
    const ws = new WebSocket(cfg.congestionWsUrl, MVTSAuth.wsProtocols());
    state.ws = ws;

    ws.addEventListener('open', () => {
      setWsStatus('connected', 'Monitoreo en vivo');
      state.protocolCounts.WebSocket += 1;
      renderProtocolCounts();
    });

    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      state.protocolCounts.WebSocket += 1;
      handleWsMessage(msg);
      renderProtocolCounts();
    });

    ws.addEventListener('close', () => {
      setWsStatus('disconnected', 'Reconectando al monitoreo...');
      setTimeout(connectWebSocket, 2200);
    });

    ws.addEventListener('error', () => {
      ws.close();
    });
  }

  function handleWsMessage(msg) {
    switch (msg.type) {
      case 'SNAPSHOT': {
        state.nodes = msg.payload.nodes || [];
        state.roads = msg.payload.roads || [];
        state.vehicles.clear();
        for (const v of msg.payload.vehicles || []) state.vehicles.set(v.id, v);
        state.trafficLights.clear();
        for (const l of msg.payload.trafficLights || []) state.trafficLights.set(l.id, l);
        state.activeCongestions.clear();
        for (const c of msg.payload.activeCongestions || []) state.activeCongestions.set(c.id, c);
        state.recentDeliveries = msg.payload.recentDeliveries || [];
        state.traces = msg.payload.recentTraces || [];

        renderStaticTopology();
        renderAllDynamic();
        break;
      }
      case 'VEHICLE_UPDATE': {
        state.vehicles.set(msg.payload.id, msg.payload);
        renderVehiclesLayer();
        renderVehiclesList();
        renderKpis();
        if (state.selectedVehicleId === msg.payload.id) renderInspector();
        break;
      }
      case 'TRAFFIC_LIGHT_UPDATE': {
        state.trafficLights.set(msg.payload.id, msg.payload);
        renderTrafficLightsLayer();
        renderTrafficLightsPanel();
        renderKpis();
        if (state.selectedLightId === msg.payload.id) renderInspector();
        break;
      }
      case 'CONGESTION_ALERT': {
        const isNew = !state.activeCongestions.has(msg.payload.id);
        state.activeCongestions.set(msg.payload.id, msg.payload);
        if (isNew) {
          state.bannerDismissedId = null;
          showToast(`⚠ Congestión [${msg.payload.severity}] en ${msg.payload.zone}`);
        }
        renderCongestionsLayer();
        renderCongestionsPanel();
        renderAlertBanner();
        renderKpis();
        break;
      }
      case 'CONGESTION_RESOLVED': {
        state.activeCongestions.delete(msg.payload.id);
        showToast(`✓ Congestión despejada en ${msg.payload.zone}`);
        renderCongestionsLayer();
        renderCongestionsPanel();
        renderAlertBanner();
        renderKpis();
        break;
      }
      case 'DELIVERY_RECORDED': {
        state.recentDeliveries.unshift(msg.payload);
        if (state.recentDeliveries.length > 30) state.recentDeliveries.pop();
        showToast(
          `📦 Entrega: ${msg.payload.vehicleId} descargó ${msg.payload.quantityTons}t de ${msg.payload.materialType}`
        );
        renderDeliveriesList();
        renderKpis();
        break;
      }
      case 'PROTOCOL_TRACE': {
        const trace = msg.payload;
        if (state.protocolCounts[trace.protocol] !== undefined) {
          state.protocolCounts[trace.protocol] += 1;
        }
        state.traces.unshift(trace);
        if (state.traces.length > 60) state.traces.pop();
        renderProtocolFeed();
        break;
      }
      case 'COMMAND_RESULT': {
        showToast(msg.payload.message);
        break;
      }
    }
  }

  function confirmTrafficLightCommand(light, color, controlMode) {
    const dialog = document.getElementById('confirm-light-dialog');
    const action = controlMode === 'AUTO'
      ? 'restablecer el ciclo automático'
      : `cambiar a ${COLOR_NAMES[color]}`;
    document.getElementById('confirm-light-detail').textContent =
      `Semáforo ${light.id} (${light.zone}). Estado actual: ${COLOR_NAMES[light.color] || light.color}. Acción: ${action}.`;
    dialog.returnValue = 'cancel';
    return new Promise((resolve) => {
      dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
      dialog.showModal();
    });
  }

  // Todas las rutas de orden (mapa, lista y alertas) pasan por la misma confirmación.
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

  // Envío de orden de cambio de semáforo (REST directo o WebSocket -> gRPC -> Gestor Semáforos -> TCP)
  async function dispatchTrafficLightCommand(trafficLightId, color, controlMode) {
    const channel = document.getElementById('command-channel').value;
    const reason =
      controlMode === 'AUTO'
        ? 'Restablecimiento a ciclo automático desde Estación Central'
        : `Orden manual a ${color} desde Centro de Control para gestionar tránsito`;

    if (channel === 'WS_GRPC' && state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(
        JSON.stringify({
          type: 'OVERRIDE_TRAFFIC_LIGHT',
          payload: {
            trafficLightId,
            targetColor: color,
            controlMode,
            requestedBy: 'OPERADOR_CENTRAL_WS',
            reason
          }
        })
      );
      showToast(`Orden enviada a ${trafficLightId}. Esperando confirmación del controlador...`);
      return;
    }

    try {
      const endpoint =
        controlMode === 'AUTO'
          ? `${cfg.trafficLightApiBase}/api/traffic-lights/${encodeURIComponent(trafficLightId)}/mode`
          : `${cfg.trafficLightApiBase}/api/traffic-lights/${encodeURIComponent(trafficLightId)}/state`;
      const body =
        controlMode === 'AUTO'
          ? { controlMode: 'AUTO', requestedBy: 'OPERADOR_CENTRAL_REST', reason }
          : { color, controlMode: 'MANUAL', requestedBy: 'OPERADOR_CENTRAL_REST', reason };

      const res = await MVTSAuth.fetch(endpoint, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const data = await res.json();
      state.protocolCounts.REST += 1;
      renderProtocolCounts();
      if (!res.ok) {
        showToast(`Error: ${data.error || 'No se pudo cambiar semáforo'}`);
      } else {
        showToast(data.message || `Semáforo ${trafficLightId}: orden confirmada.`);
      }
    } catch (err) {
      showToast(`Error de red REST: ${err.message}`);
    }
  }

  async function resolveCongestion(congestionId) {
    try {
      const res = await MVTSAuth.fetch(
        `${cfg.congestionApiBase}/api/congestions/${encodeURIComponent(congestionId)}/resolve`,
        { method: 'PATCH' }
      );
      state.protocolCounts.REST += 1;
      renderProtocolCounts();
      if (res.ok) {
        state.activeCongestions.delete(congestionId);
        renderCongestionsLayer();
        renderCongestionsPanel();
        renderAlertBanner();
        renderKpis();
      }
    } catch (err) {
      showToast(`Error resolviendo congestión: ${err.message}`);
    }
  }

  // Sincronización explícita REST ("Solicita ubicación de camiones")
  async function syncFromRest() {
    try {
      const [vehRes, lightRes] = await Promise.all([
        MVTSAuth.fetch(`${cfg.vehicleApiBase}/api/vehicles`),
        MVTSAuth.fetch(`${cfg.trafficLightApiBase}/api/traffic-lights`)
      ]);
      const vehData = await vehRes.json();
      const lightData = await lightRes.json();
      state.protocolCounts.REST += 2;

      for (const v of vehData.vehicles || []) state.vehicles.set(v.id, v);
      for (const l of lightData.trafficLights || []) state.trafficLights.set(l.id, l);

      renderAllDynamic();
      showToast(`Mapa actualizado: ${(vehData.vehicles || []).length} camiones, ${(lightData.trafficLights || []).length} semáforos`);
    } catch (err) {
      showToast(`Error sincronizando REST: ${err.message}`);
    }
  }

  // Renderizado estático de caminos y nodos de la mina
  function renderStaticTopology() {
    const roadsLayer = document.getElementById('layer-roads');
    const nodesLayer = document.getElementById('layer-nodes');
    roadsLayer.innerHTML = '';
    nodesLayer.innerHTML = '';

    const nodeById = new Map(state.nodes.map((n) => [n.id, n]));

    for (const road of state.roads) {
      const from = nodeById.get(road.from);
      const to = nodeById.get(road.to);
      if (!from || !to) continue;

      // Base de carretera minera
      roadsLayer.appendChild(
        el('line', {
          x1: from.coordinates.x,
          y1: from.coordinates.y,
          x2: to.coordinates.x,
          y2: to.coordinates.y,
          stroke: '#1e293b',
          'stroke-width': 18,
          'stroke-linecap': 'round'
        })
      );

      // Línea central discontinua
      roadsLayer.appendChild(
        el('line', {
          x1: from.coordinates.x,
          y1: from.coordinates.y,
          x2: to.coordinates.x,
          y2: to.coordinates.y,
          stroke: '#475569',
          'stroke-width': 2,
          'stroke-dasharray': '8 8'
        })
      );

      // Etiqueta de pendiente
      const midX = (from.coordinates.x + to.coordinates.x) / 2;
      const midY = (from.coordinates.y + to.coordinates.y) / 2;
      const labelBg = el('rect', {
        x: midX - 24,
        y: midY - 9,
        width: 48,
        height: 16,
        rx: 4,
        fill: 'rgba(15,23,42,0.85)',
        stroke: 'rgba(71,85,105,0.5)'
      });
      const labelTxt = el('text', {
        x: midX,
        y: midY + 3,
        'text-anchor': 'middle',
        fill: '#94a3b8',
        'font-size': 9,
        'font-family': 'monospace'
      });
      labelTxt.textContent = `${road.slopePercent}%`;
      roadsLayer.appendChild(labelBg);
      roadsLayer.appendChild(labelTxt);
    }

    for (const node of state.nodes) {
      if (node.type === 'INTERSECTION') continue;

      const g = el('g');
      const isLoading = node.type === 'LOADING';
      const fill = isLoading ? '#f59e0b' : node.id === 'N_PLANTA' ? '#38bdf8' : '#a855f7';

      g.appendChild(
        el('rect', {
          x: node.coordinates.x - 16,
          y: node.coordinates.y - 16,
          width: 32,
          height: 32,
          rx: 8,
          fill: '#0f172a',
          stroke: fill,
          'stroke-width': 2.5
        })
      );

      const icon = el('text', {
        x: node.coordinates.x,
        y: node.coordinates.y + 5,
        'text-anchor': 'middle',
        fill,
        'font-size': 15
      });
      icon.textContent = isLoading ? '⛏' : node.id === 'N_PLANTA' ? '🏭' : '⛰';
      g.appendChild(icon);

      const lbl = el('text', {
        x: node.coordinates.x,
        y: node.coordinates.y + 32,
        'text-anchor': 'middle',
        fill: '#e2e8f0',
        'font-size': 11,
        'font-weight': 700
      });
      lbl.textContent = node.zone;
      g.appendChild(lbl);

      nodesLayer.appendChild(g);
    }
  }

  function renderCongestionsLayer() {
    const layer = document.getElementById('layer-congestions');
    layer.innerHTML = '';

    for (const cong of state.activeCongestions.values()) {
      const light = cong.trafficLightId ? state.trafficLights.get(cong.trafficLightId) : null;
      const node = state.nodes.find((n) => n.zone === cong.zone);
      const cx = light ? light.coordinates.x : node ? node.coordinates.x : 505;
      const cy = light ? light.coordinates.y : node ? node.coordinates.y : 325;

      const ring = el('circle', {
        cx,
        cy,
        r: 56,
        fill: 'rgba(239, 68, 68, 0.22)',
        stroke: '#ef4444',
        'stroke-width': 2.5,
        'stroke-dasharray': '6 4',
        class: 'congestion-pulse'
      });
      layer.appendChild(ring);

      const badge = el('text', {
        x: cx,
        y: cy - 62,
        'text-anchor': 'middle',
        fill: '#fca5a5',
        'font-size': 11,
        'font-weight': 800
      });
      badge.textContent = `⚠ CONGESTIÓN ${cong.severity} (${cong.vehicleCount})`;
      layer.appendChild(badge);
    }
  }

  function renderTrafficLightsLayer() {
    const layer = document.getElementById('layer-traffic-lights');
    layer.innerHTML = '';

    const colorHex = { GREEN: '#10b981', YELLOW: '#f59e0b', RED: '#ef4444' };

    for (const light of state.trafficLights.values()) {
      const g = el('g', { style: 'cursor:pointer' });
      g.addEventListener('click', () => {
        state.selectedLightId = light.id;
        state.selectedVehicleId = null;
        renderInspector();
        renderTrafficLightsPanel();
      });

      const cx = light.coordinates.x;
      const cy = light.coordinates.y;
      const activeColor = colorHex[light.color] || '#94a3b8';

      // Anillo de intersección
      g.appendChild(
        el('circle', {
          cx,
          cy,
          r: 23,
          fill: '#0f172a',
          stroke: state.selectedLightId === light.id ? '#f59e0b' : activeColor,
          'stroke-width': state.selectedLightId === light.id ? 3.5 : 2.5
        })
      );

      // Carcasa de semáforo vertical 3 luces
      g.appendChild(
        el('rect', {
          x: cx - 7,
          y: cy - 17,
          width: 14,
          height: 34,
          rx: 5,
          fill: '#020617',
          stroke: '#334155',
          'stroke-width': 1
        })
      );

      const lights = [
        { c: 'RED', dy: -10 },
        { c: 'YELLOW', dy: 0 },
        { c: 'GREEN', dy: 10 }
      ];
      for (const bulb of lights) {
        const isLit = light.color === bulb.c;
        g.appendChild(
          el('circle', {
            cx,
            cy: cy + bulb.dy,
            r: isLit ? 4.4 : 3.2,
            fill: isLit ? colorHex[bulb.c] : '#1e293b',
            filter: isLit ? (bulb.c === 'GREEN' ? 'url(#glow-green)' : 'url(#glow-red)') : ''
          })
        );
      }

      // Etiqueta ID + Modo
      const lbl = el('text', {
        x: cx,
        y: cy + 36,
        'text-anchor': 'middle',
        fill: '#f8fafc',
        'font-size': 10.5,
        'font-weight': 700
      });
      lbl.textContent = `${light.id}${light.controlMode === 'MANUAL' ? ' [MAN]' : ''}`;
      g.appendChild(lbl);

      layer.appendChild(g);
    }
  }

  function renderVehiclesLayer() {
    const layer = document.getElementById('layer-vehicles');
    layer.innerHTML = '';

    for (const v of state.vehicles.values()) {
      const g = el('g', {
        transform: `translate(${v.coordinates.x}, ${v.coordinates.y})`,
        style: 'cursor:pointer'
      });

      g.addEventListener('click', () => {
        state.selectedVehicleId = v.id;
        state.selectedLightId = null;
        renderInspector();
      });

      const fill =
        v.status === 'WAITING_LIGHT'
          ? '#f59e0b'
          : v.status === 'CONGESTED'
            ? '#ef4444'
            : v.status === 'LOADING' || v.status === 'UNLOADING'
              ? '#a855f7'
              : v.tripDirection === 'LOADED_TO_DESTINATION'
                ? '#38bdf8'
                : '#94a3b8';

      // Cuerpo del camión minero orientado por rumbo
      const body = el('g', { transform: `rotate(${v.headingDeg || 0})` });
      body.appendChild(
        el('rect', {
          x: -14,
          y: -8,
          width: 28,
          height: 16,
          rx: 4,
          fill,
          stroke: '#020617',
          'stroke-width': 1.8
        })
      );
      // Cabina delantera
      body.appendChild(
        el('rect', {
          x: 6,
          y: -6,
          width: 7,
          height: 12,
          rx: 2,
          fill: '#0f172a'
        })
      );
      g.appendChild(body);

      // Etiqueta superior
      const tag = el('text', {
        x: 0,
        y: -12,
        'text-anchor': 'middle',
        fill: '#f8fafc',
        'font-size': 10,
        'font-weight': 800
      });
      tag.textContent = `${v.id} · ${Math.round(v.speedKmh)}km/h`;
      g.appendChild(tag);

      layer.appendChild(g);
    }
  }

  function renderInspector() {
    const bar = document.getElementById('map-inspector');
    if (state.selectedLightId) {
      const l = state.trafficLights.get(state.selectedLightId);
      if (l) {
        bar.innerHTML = `
          <div>
            <strong>🚦 ${l.id} — ${l.name}</strong> ·
            Estado: <b>${l.color}</b> (${l.controlMode}) ·
            Controlador: <b>${l.connected ? 'Conectado' : 'Desconectado'}</b> ·
            Último cambio: ${l.lastChangedBy}
          </div>
          <div style="display:flex;gap:6px;">
            <button class="btn btn-success btn-sm" data-cmd="${l.id}|GREEN|MANUAL">Verde</button>
            <button class="btn btn-secondary btn-sm" data-cmd="${l.id}|YELLOW|MANUAL">Amarillo</button>
            <button class="btn btn-secondary btn-sm" data-cmd="${l.id}|RED|MANUAL">Rojo</button>
            <button class="btn btn-primary btn-sm" data-cmd="${l.id}|${l.color}|AUTO">Ciclo automático</button>
          </div>`;
        return;
      }
    }

    if (state.selectedVehicleId) {
      const v = state.vehicles.get(state.selectedVehicleId);
      if (v) {
        bar.innerHTML = `
          <div>
            <strong>🚛 ${v.id} (${v.model})</strong> ·
            Zona: <b>${v.currentZone}</b> ·
            Vel: <b>${v.speedKmh} km/h</b> ·
            Carga: <b>${v.currentLoadTons}t ${v.materialType}</b> ·
            GPS: ${v.coordinates.latitude}, ${v.coordinates.longitude}
          </div>
          <span class="status-tag tag-${v.status}">${v.status}</span>`;
        return;
      }
    }

    bar.innerHTML =
      '<span class="inspector-hint">Selecciona un semáforo o vehículo en el mapa para ver detalles en vivo y acciones rápidas.</span>';
  }

  function renderTrafficLightsPanel() {
    const container = document.getElementById('traffic-lights-list');
    const lights = Array.from(state.trafficLights.values()).sort((a, b) => a.id.localeCompare(b.id));
    container.innerHTML = lights
      .map(
        (l) => `
      <div class="light-card ${state.selectedLightId === l.id ? 'selected' : ''}">
        <div class="light-card-top">
          <div class="light-title">
            <span class="signal-bulb bulb-${l.color}"></span>
            <span>${l.id} · ${l.zone}</span>
          </div>
          <span class="status-tag ${l.connected ? 'tag-MOVING' : 'tag-OFFLINE'}">
             ${l.connected ? 'Conectado' : 'Desconectado'} · ${l.controlMode === 'AUTO' ? 'Automático' : 'Manual'}
          </span>
        </div>
        <div class="light-meta">
          <span>Color: <b>${l.color}</b></span>
          <span>Por: ${l.lastChangedBy}</span>
        </div>
        <div class="light-controls">
          <button class="ctrl-btn ${l.color === 'GREEN' ? 'active-GREEN' : ''}" data-cmd="${l.id}|GREEN|MANUAL">VERDE</button>
          <button class="ctrl-btn ${l.color === 'YELLOW' ? 'active-YELLOW' : ''}" data-cmd="${l.id}|YELLOW|MANUAL">AMARILLO</button>
          <button class="ctrl-btn ${l.color === 'RED' ? 'active-RED' : ''}" data-cmd="${l.id}|RED|MANUAL">ROJO</button>
          <button class="ctrl-btn ${l.controlMode === 'AUTO' ? 'active-AUTO' : ''}" data-cmd="${l.id}|${l.color}|AUTO">AUTOMÁTICO</button>
        </div>
      </div>`
      )
      .join('');
  }

  function renderCongestionsPanel() {
    const container = document.getElementById('congestions-list');
    const active = Array.from(state.activeCongestions.values());
    if (active.length === 0) {
      container.innerHTML =
        '<div class="empty-state">Sin congestiones activas. El tránsito fluye con normalidad.</div>';
      return;
    }

    container.innerHTML = active
      .map(
        (c) => `
      <div class="congestion-card sev-${c.severity}">
        <div class="congestion-header">
          <span>⚠ ${c.zone} ${c.trafficLightId ? `(${c.trafficLightId})` : ''}</span>
          <span class="sev-pill sev-${c.severity}">${c.severity}</span>
        </div>
        <div><b>Camiones (${c.vehicleCount}):</b> ${c.vehicleIds.join(', ')} · Vel. prom: ${c.averageSpeedKmh} km/h</div>
        <div><b>Condición:</b> ${c.conditions.primaryCause}</div>
        <div class="congestion-rec">💡 ${c.conditions.preventiveRecommendation}</div>
        <div class="congestion-actions">
          ${
            c.trafficLightId
              ? `<button class="btn btn-success btn-sm" data-cmd="${c.trafficLightId}|GREEN|MANUAL">🟢 Liberar ${c.trafficLightId}</button>`
              : ''
          }
          <button class="btn btn-secondary btn-sm" data-resolve="${c.id}">✓ Marcar Resuelta</button>
        </div>
      </div>`
      )
      .join('');
  }

  function renderAlertBanner() {
    const banner = document.getElementById('alert-banner');
    const active = Array.from(state.activeCongestions.values());
    if (active.length === 0) {
      banner.classList.add('hidden');
      return;
    }
    const top = active[0];
    if (state.bannerDismissedId === top.id) {
      banner.classList.add('hidden');
      return;
    }

    document.getElementById('alert-banner-title').textContent =
      `ADVERTENCIA DE CONGESTIÓN [${top.severity}] EN ${top.zone.toUpperCase()}`;
    document.getElementById('alert-banner-detail').textContent =
      `${top.conditions.primaryCause}. Sugerencia: ${top.conditions.preventiveRecommendation}`;

    const clearBtn = document.getElementById('alert-banner-clear-light');
    if (top.trafficLightId) {
      clearBtn.style.display = 'inline-flex';
      clearBtn.textContent = `🟢 Cambiar ${top.trafficLightId} a VERDE`;
      clearBtn.onclick = () => sendTrafficLightCommand(top.trafficLightId, 'GREEN', 'MANUAL');
    } else {
      clearBtn.style.display = 'none';
    }

    document.getElementById('alert-banner-dismiss').onclick = () => {
      state.bannerDismissedId = top.id;
      banner.classList.add('hidden');
    };

    banner.classList.remove('hidden');
  }

  function renderVehiclesList() {
    const container = document.getElementById('vehicles-list');
    const vehicles = Array.from(state.vehicles.values()).sort((a, b) => a.id.localeCompare(b.id));
    if (vehicles.length === 0) {
      container.innerHTML = '<div class="empty-state">Esperando posiciones de vehículos...</div>';
      return;
    }

    container.innerHTML = vehicles
      .map(
        (v) => `
      <div class="compact-row">
        <div>
          <strong>${v.id}</strong> · ${v.currentZone}<br/>
          <span style="color:#94a3b8;font-size:0.72rem;">${v.currentLoadTons > 0 ? `${v.currentLoadTons}t ${v.materialType}` : 'Retorno vacío'} · ${v.speedKmh} km/h</span>
        </div>
        <span class="status-tag tag-${v.status}">${v.status}</span>
      </div>`
      )
      .join('');
  }

  function renderDeliveriesList() {
    const container = document.getElementById('deliveries-list');
    if (state.recentDeliveries.length === 0) {
      container.innerHTML = '<div class="empty-state">Aún no hay entregas registradas.</div>';
      return;
    }

    container.innerHTML = state.recentDeliveries
      .slice(0, 15)
      .map((d) => {
        const t = new Date(d.deliveredAt).toLocaleTimeString('es-MX', { hour12: false });
        return `
        <div class="compact-row">
          <div>
            <strong>${d.vehicleId}</strong> · ${d.materialType} (${d.quantityTons} t)<br/>
            <span style="color:#94a3b8;font-size:0.72rem;">${d.originZone} → ${d.destinationZone}</span>
          </div>
          <span style="color:#7dd3fc;font-family:monospace;font-size:0.72rem;">${t}</span>
        </div>`;
      })
      .join('');
  }

  function renderProtocolCounts() {
    for (const [proto, val] of Object.entries(state.protocolCounts)) {
      const node = document.getElementById(`cnt-${proto}`);
      if (node) node.textContent = String(val);
    }
  }

  function renderProtocolFeed() {
    renderProtocolCounts();
    const container = document.getElementById('protocol-feed');
    container.innerHTML = state.traces
      .slice(0, 28)
      .map((tr) => {
        const time = new Date(tr.timestamp).toLocaleTimeString('es-MX', { hour12: false });
        return `
        <div class="trace-row">
          <span class="trace-time">${time}</span>
          <span class="proto-badge proto-${tr.protocol}">${tr.protocol}</span>
          <span class="trace-route">${tr.source} → ${tr.target}</span>
          <span class="trace-msg">${tr.summary}</span>
        </div>`;
      })
      .join('');
  }

  function renderKpis() {
    const vehicles = Array.from(state.vehicles.values());
    const activeVeh = vehicles.filter((v) => v.status !== 'OFFLINE').length;
    const stoppedVeh = vehicles.filter(
      (v) => v.status === 'WAITING_LIGHT' || v.status === 'CONGESTED'
    ).length;

    const lights = Array.from(state.trafficLights.values());
    const connectedLights = lights.filter((l) => l.connected).length;
    const manualLights = lights.filter((l) => l.controlMode === 'MANUAL').length;

    const totalTons = state.recentDeliveries.reduce((s, d) => s + Number(d.quantityTons || 0), 0);

    document.getElementById('kpi-vehicles').textContent = String(activeVeh);
    document.getElementById('kpi-stopped').textContent = String(stoppedVeh);
    document.getElementById('kpi-lights').textContent = `${connectedLights} / ${lights.length || 5}`;
    document.getElementById('kpi-lights-sub').textContent = `${manualLights} en control manual`;
    document.getElementById('kpi-congestions').textContent = String(state.activeCongestions.size);
    document.getElementById('kpi-deliveries').textContent = `${Math.round(totalTons).toLocaleString('es-MX')} t`;
    document.getElementById('kpi-deliveries-sub').textContent = `${state.recentDeliveries.length} viajes recientes`;
  }

  function renderAllDynamic() {
    renderCongestionsLayer();
    renderTrafficLightsLayer();
    renderVehiclesLayer();
    renderTrafficLightsPanel();
    renderCongestionsPanel();
    renderAlertBanner();
    renderVehiclesList();
    renderDeliveriesList();
    renderProtocolFeed();
    renderKpis();
    renderInspector();
  }

  // Exponer helpers para botones inline
  // Delegación de eventos: la CSP del sitio no permite manejadores onclick en línea.
  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-cmd],[data-resolve]') : null;
    if (!target) return;
    if (target.dataset.cmd) {
      const [id, color, mode] = target.dataset.cmd.split('|');
      sendTrafficLightCommand(id, color, mode);
    } else if (target.dataset.resolve) {
      resolveCongestion(target.dataset.resolve);
    }
  });

  // Tabs de Flota / Entregas
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach((c) => c.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(`tab-${btn.dataset.tab}`).classList.add('active');
    });
  });

  document.getElementById('btn-refresh-rest').addEventListener('click', syncFromRest);

  MVTSAuth.ready.then(connectWebSocket);
})();

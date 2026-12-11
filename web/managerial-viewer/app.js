(() => {
  const cfg = window.MVTS_CONFIG || {
    reportApiBase: 'http://localhost:3004',
    controlCenterUrl: 'http://localhost:4100'
  };

  document.getElementById('link-operator').href = cfg.controlCenterUrl;

  let currentPeriod = 'week';

  const MATERIAL_COLORS = {
    COBRE: '#f59e0b',
    ORO: '#facc15',
    HIERRO: '#38bdf8',
    PLATA: '#cbd5e1',
    ESTERIL: '#a855f7'
  };

  async function loadAllReports() {
    const material = document.getElementById('material-filter').value;
    const severity = document.getElementById('severity-filter').value;

    const matParams = new URLSearchParams({ period: currentPeriod });
    if (material) matParams.set('material', material);

    const congParams = new URLSearchParams({ period: currentPeriod });
    if (severity) congParams.set('severity', severity);

    try {
      const [summaryRes, matRes, congRes] = await Promise.all([
        MVTSAuth.fetch(`${cfg.reportApiBase}/api/reports/summary`),
        MVTSAuth.fetch(`${cfg.reportApiBase}/api/reports/materials?${matParams}`),
        MVTSAuth.fetch(`${cfg.reportApiBase}/api/reports/congestions?${congParams}`)
      ]);

      const summary = await summaryRes.json();
      const matReport = await matRes.json();
      const congReport = await congRes.json();

      renderSummary(summary);
      renderMaterialReport(matReport);
      renderCongestionReport(congReport);
    } catch (err) {
      console.error('Error cargando reportes gerenciales:', err);
    }
  }

  function renderSummary(summary) {
    const fmt = (n) => `${Math.round(n || 0).toLocaleString('es-MX')} t`;
    document.getElementById('kpi-day-tons').textContent = fmt(summary.materials.dayTons);
    document.getElementById('kpi-day-trips').textContent = `${summary.materials.dayTrips} viajes`;
    document.getElementById('kpi-week-tons').textContent = fmt(summary.materials.weekTons);
    document.getElementById('kpi-week-trips').textContent = `${summary.materials.weekTrips} viajes`;
    document.getElementById('kpi-month-tons').textContent = fmt(summary.materials.monthTons);
    document.getElementById('kpi-month-trips').textContent = `${summary.materials.monthTrips} viajes`;

    document.getElementById('kpi-cong-total').textContent = String(summary.congestions.monthTotal);
    document.getElementById('kpi-cong-sub').textContent =
      `Activas: ${summary.congestions.activeCount} · Zona crítica: ${summary.congestions.topZone}`;

    const fleet = summary.liveOperations?.fleet;
    const lights = summary.liveOperations?.trafficLights;
    if (fleet?.reachable) {
      document.getElementById('kpi-live-fleet').textContent = `${fleet.activeVehicles} / ${fleet.totalVehicles} cam.`;
      document.getElementById('kpi-live-lights').textContent = lights?.reachable
        ? `Semáforos en ROJO: ${lights.redLights} · Manuales: ${lights.manualLights}`
        : 'Gestor de Semáforos sin respuesta gRPC';
    } else {
      document.getElementById('kpi-live-fleet').textContent = 'Modo histórico';
      document.getElementById('kpi-live-lights').textContent = 'Servicios operativos en espera';
    }
  }

  function renderMaterialReport(report) {
    document.getElementById('material-report-title').textContent =
      `Material Transportado · ${report.periodLabel}`;
    document.getElementById('material-report-sub').textContent =
      `Total: ${report.totalTons.toLocaleString('es-MX')} toneladas en ${report.totalTrips} viajes (promedio ${report.averageTonsPerTrip} t/viaje)`;

    renderTimelineChart(report.timeline);
    renderMaterialBreakdown(report.byMaterial, report.byDestination);

    document.getElementById('deliveries-count-badge').textContent = `${report.deliveries.length} registros`;
    const tbody = document.getElementById('table-deliveries');
    if (report.deliveries.length === 0) {
      tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#94a3b8;">Sin entregas registradas en este periodo.</td></tr>';
      return;
    }

    tbody.innerHTML = report.deliveries
      .slice(0, 60)
      .map(
        (d) => `
      <tr>
        <td style="font-family:monospace;">${d.id}</td>
        <td>${new Date(d.deliveredAt).toLocaleString('es-MX')}</td>
        <td><strong>${d.vehicleId}</strong><br/><span style="color:#94a3b8;font-size:0.72rem;">${d.vehicleName}</span></td>
        <td><span class="pill pill-${d.materialType}">${d.materialType}</span></td>
        <td><strong>${d.quantityTons.toLocaleString('es-MX')} t</strong></td>
        <td>${d.originZone}</td>
        <td>${d.destinationZone}</td>
      </tr>`
      )
      .join('');
  }

  function renderTimelineChart(timeline) {
    const box = document.getElementById('chart-timeline');
    if (!timeline || timeline.length === 0) {
      box.innerHTML = '<div style="color:#94a3b8;padding:30px;text-align:center;">Sin datos en el periodo seleccionado.</div>';
      return;
    }

    const width = 560;
    const height = 220;
    const padLeft = 46;
    const padBottom = 34;
    const padTop = 18;
    const plotW = width - padLeft - 14;
    const plotH = height - padTop - padBottom;

    const maxVal = Math.max(...timeline.map((t) => t.totalTons), 1);
    const barGap = 10;
    const barW = Math.max(18, Math.min(54, (plotW - barGap * (timeline.length - 1)) / timeline.length));

    const bars = timeline
      .map((item, i) => {
        const x = padLeft + i * (barW + barGap);
        const h = (item.totalTons / maxVal) * plotH;
        const y = padTop + (plotH - h);
        return `
        <g>
          <rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="4" fill="#38bdf8" opacity="0.88" />
          <text x="${x + barW / 2}" y="${y - 5}" text-anchor="middle" fill="#e2e8f0" font-size="10" font-weight="700">${Math.round(item.totalTons)}</text>
          <text x="${x + barW / 2}" y="${height - 12}" text-anchor="middle" fill="#94a3b8" font-size="10">${item.label}</text>
        </g>`;
      })
      .join('');

    box.innerHTML = `
      <svg viewBox="0 0 ${width} ${height}" style="width:100%;height:auto;">
        <line x1="${padLeft}" y1="${padTop}" x2="${padLeft}" y2="${padTop + plotH}" stroke="#334155" />
        <line x1="${padLeft}" y1="${padTop + plotH}" x2="${width - 10}" y2="${padTop + plotH}" stroke="#334155" />
        <text x="8" y="${padTop + 8}" fill="#94a3b8" font-size="10">${Math.round(maxVal)}t</text>
        <text x="16" y="${padTop + plotH}" fill="#94a3b8" font-size="10">0t</text>
        ${bars}
      </svg>`;
  }

  function renderMaterialBreakdown(byMaterial, byDestination) {
    const box = document.getElementById('chart-materials');
    box.innerHTML = byMaterial
      .map(
        (m) => `
      <div class="bar-item">
        <div class="bar-top">
          <span><strong>${m.materialType}</strong> (${m.tripCount} viajes)</span>
          <span><b>${m.totalTons.toLocaleString('es-MX')} t</b> · ${m.sharePercent}%</span>
        </div>
        <div class="bar-track">
          <div class="bar-fill" style="width:${Math.max(m.sharePercent, m.totalTons > 0 ? 3 : 0)}%;background:${MATERIAL_COLORS[m.materialType] || '#38bdf8'};"></div>
        </div>
      </div>`
      )
      .join('');

    const destBox = document.getElementById('destinations-summary');
    destBox.innerHTML = byDestination
      .map(
        (d) => `
      <div class="dest-chip">
        <div style="color:#94a3b8;font-size:0.72rem;">Destino</div>
        <strong>${d.destinationZone}</strong>
        <div>${d.totalTons.toLocaleString('es-MX')} t · ${d.tripCount} viajes</div>
      </div>`
      )
      .join('');
  }

  function renderCongestionReport(report) {
    document.getElementById('congestion-report-title').textContent =
      `Congestiones y Condiciones · ${report.periodLabel}`;
    document.getElementById('congestion-report-sub').textContent =
      `${report.totalEvents} eventos (${report.activeEvents} activas, ${report.resolvedEvents} resueltas) · Demora promedio: ${report.averageDelaySec}s · Prom. vehículos: ${report.averageVehiclesInvolved}`;

    // Hallazgos preventivos
    const insightsUl = document.getElementById('preventive-insights-list');
    insightsUl.innerHTML = report.preventiveInsights.map((i) => `<li>${i}</li>`).join('');

    // Zonas
    const zonesBox = document.getElementById('chart-zones');
    const maxZone = Math.max(...report.byZone.map((z) => z.count), 1);
    zonesBox.innerHTML =
      report.byZone.length === 0
        ? '<div style="color:#94a3b8;">Sin congestiones en este periodo.</div>'
        : report.byZone
            .map(
              (z) => `
          <div class="bar-item">
            <div class="bar-top">
              <span><strong>${z.zone}</strong> (pendiente ${z.avgSlopePercent}%)</span>
              <span><b>${z.count} eventos</b> · demora ${z.avgDelaySec}s</span>
            </div>
            <div class="bar-track">
              <div class="bar-fill" style="width:${Math.round((z.count / maxZone) * 100)}%;background:#ef4444;"></div>
            </div>
          </div>`
            )
            .join('');

    // Condiciones asociadas
    const condBox = document.getElementById('conditions-breakdown');
    condBox.innerHTML = `
      <div class="cond-box">
        <h4>Por Severidad</h4>
        <div>Crítica: <b>${report.bySeverity.CRITICAL}</b></div>
        <div>Alta: <b>${report.bySeverity.HIGH}</b></div>
        <div>Media: <b>${report.bySeverity.MEDIUM}</b></div>
        <div>Baja: <b>${report.bySeverity.LOW}</b></div>
      </div>
      <div class="cond-box">
        <h4>Por Turno Minero</h4>
        <div>Mañana (06-14h): <b>${report.byShift.MANANA}</b></div>
        <div>Tarde (14-22h): <b>${report.byShift.TARDE}</b></div>
        <div>Noche (22-06h): <b>${report.byShift.NOCHE}</b></div>
      </div>
      <div class="cond-box">
        <h4>Semáforos Asociados</h4>
        ${
          report.byTrafficLight.length === 0
            ? '<div>Sin semáforos asociados</div>'
            : report.byTrafficLight
                .slice(0, 4)
                .map((l) => `<div><b>${l.trafficLightId}</b>: ${l.count} ev. (${l.redLightSharePercent}% en ROJO)</div>`)
                .join('')
        }
      </div>
      <div class="cond-box">
        <h4>Horas Pico</h4>
        ${
          report.peakHours.length === 0
            ? '<div>Sin datos</div>'
            : report.peakHours
                .slice(0, 4)
                .map((h) => `<div>${String(h.hour).padStart(2, '0')}:00h → <b>${h.count}</b> ev.</div>`)
                .join('')
        }
      </div>`;

    // Tabla de eventos
    document.getElementById('congestions-count-badge').textContent = `${report.events.length} eventos`;
    const tbody = document.getElementById('table-congestions');
    if (report.events.length === 0) {
      tbody.innerHTML =
        '<tr><td colspan="7" style="text-align:center;color:#94a3b8;">No se registran congestiones con los filtros seleccionados.</td></tr>';
      return;
    }

    tbody.innerHTML = report.events
      .map(
        (e) => `
      <tr>
        <td>${new Date(e.detectedAt).toLocaleString('es-MX')}</td>
        <td><strong>${e.zone}</strong><br/><span style="color:#94a3b8;font-size:0.72rem;">${e.trafficLightId || 'Sin semáforo'}</span></td>
        <td><span class="pill pill-${e.severity}">${e.severity}</span></td>
        <td><span class="pill pill-${e.status}">${e.status}</span></td>
        <td><b>${e.vehicleCount}</b> (${e.vehicleIds.join(', ')})<br/><span style="color:#94a3b8;font-size:0.72rem;">${e.averageSpeedKmh} km/h · ${e.estimatedDelaySec}s</span></td>
        <td>Luz: <b>${e.conditions.trafficLightColor}</b> (${e.conditions.trafficLightMode})<br/>Turno: ${e.conditions.shift} · Pend.: ${e.conditions.roadSlopePercent}%</td>
        <td>${e.conditions.primaryCause}<br/><span style="color:#fde68a;font-size:0.73rem;">💡 ${e.conditions.preventiveRecommendation}</span></td>
      </tr>`
      )
      .join('');
  }

  function downloadExport(kind, format) {
    const material = document.getElementById('material-filter').value;
    const params = new URLSearchParams({ period: currentPeriod, format });
    if (kind === 'materials' && material) params.set('material', material);
    const url = `${cfg.reportApiBase}/api/reports/${kind}/export?${params}`;
    // El token viaja en la cabecera Authorization: se descarga con fetch y se guarda como archivo.
    MVTSAuth.fetch(url)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `reporte-${kind}-${currentPeriod}.${format}`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      })
      .catch((err) => console.error('Error exportando reporte:', err));
  }

  document.querySelectorAll('.period-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.period-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      currentPeriod = btn.dataset.period;
      loadAllReports();
    });
  });

  document.getElementById('material-filter').addEventListener('change', loadAllReports);
  document.getElementById('severity-filter').addEventListener('change', loadAllReports);
  document.getElementById('btn-reload').addEventListener('click', loadAllReports);

  document.getElementById('btn-export-mat-csv').addEventListener('click', () => downloadExport('materials', 'csv'));
  document.getElementById('btn-export-mat-json').addEventListener('click', () => downloadExport('materials', 'json'));
  document.getElementById('btn-export-cong-csv').addEventListener('click', () => downloadExport('congestions', 'csv'));
  document.getElementById('btn-export-cong-json').addEventListener('click', () => downloadExport('congestions', 'json'));

  MVTSAuth.ready.then(loadAllReports);
})();

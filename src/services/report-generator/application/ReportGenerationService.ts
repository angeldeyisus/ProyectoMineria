import { CongestionEvent, CongestionSeverity, MiningShift } from '../../../shared/domain/entities/CongestionEvent';
import { ALL_MATERIAL_TYPES, MaterialDelivery, MaterialType } from '../../../shared/domain/entities/MaterialDelivery';
import { ICongestionReader } from '../../../shared/domain/ports/ICongestionRepository';
import { IDeliveryQueryReader } from '../../../shared/domain/ports/IMaterialDeliveryRepository';
import { ExportedArtifact, ExportFormat, IReportExporter } from '../domain/IReportExporter';
import { IPeriodGroupingStrategy, ReportPeriod } from '../domain/IPeriodGroupingStrategy';

export interface MaterialBreakdownItem {
  readonly materialType: MaterialType;
  readonly totalTons: number;
  readonly tripCount: number;
  readonly sharePercent: number;
}

export interface TimelineBucketItem {
  readonly bucketKey: string;
  readonly label: string;
  readonly totalTons: number;
  readonly tripCount: number;
  readonly byMaterial: Record<MaterialType, number>;
}

export interface MaterialTransportReport {
  readonly period: ReportPeriod;
  readonly periodLabel: string;
  readonly fromIso: string;
  readonly toIso: string;
  readonly totalTons: number;
  readonly totalTrips: number;
  readonly averageTonsPerTrip: number;
  readonly byMaterial: MaterialBreakdownItem[];
  readonly byDestination: Array<{ destinationZone: string; totalTons: number; tripCount: number }>;
  readonly timeline: TimelineBucketItem[];
  readonly deliveries: MaterialDelivery[];
  readonly generatedAt: string;
}

export interface CongestionReport {
  readonly period: ReportPeriod;
  readonly periodLabel: string;
  readonly fromIso: string;
  readonly toIso: string;
  readonly totalEvents: number;
  readonly activeEvents: number;
  readonly resolvedEvents: number;
  readonly averageDelaySec: number;
  readonly averageVehiclesInvolved: number;
  readonly byZone: Array<{ zone: string; count: number; avgDelaySec: number; avgSlopePercent: number }>;
  readonly bySeverity: Record<CongestionSeverity, number>;
  readonly byShift: Record<MiningShift, number>;
  readonly byTrafficLight: Array<{ trafficLightId: string; count: number; redLightSharePercent: number }>;
  readonly peakHours: Array<{ hour: number; count: number }>;
  readonly preventiveInsights: string[];
  readonly events: CongestionEvent[];
  readonly generatedAt: string;
}

/**
 * SRP + OCP + DIP: Genera reportes analíticos de transporte de material (día/semana/mes)
 * y de congestiones mineras (patrones y condiciones preventivas) usando estrategias inyectadas.
 */
export class ReportGenerationService {
  private readonly periodStrategies = new Map<ReportPeriod, IPeriodGroupingStrategy>();
  private readonly exporters = new Map<ExportFormat, IReportExporter>();

  constructor(
    private readonly deliveryReader: IDeliveryQueryReader,
    private readonly congestionReader: ICongestionReader,
    periodStrategies: readonly IPeriodGroupingStrategy[],
    exporters: readonly IReportExporter[]
  ) {
    for (const s of periodStrategies) this.periodStrategies.set(s.period, s);
    for (const e of exporters) this.exporters.set(e.format, e);
  }

  public generateMaterialReport(
    period: ReportPeriod,
    materialFilter?: MaterialType,
    referenceDate: Date = new Date()
  ): MaterialTransportReport {
    const strategy = this.getPeriodStrategy(period);
    const window = strategy.getWindow(referenceDate);
    const deliveries = this.deliveryReader.findByFilter({
      fromIso: window.fromIso,
      toIso: window.toIso,
      materialType: materialFilter
    });

    const totalTons = round1(deliveries.reduce((sum, d) => sum + d.quantityTons, 0));
    const totalTrips = deliveries.length;
    const averageTonsPerTrip = totalTrips > 0 ? round1(totalTons / totalTrips) : 0;

    // Desglose por tipo de material
    const materialMap = new Map<MaterialType, { tons: number; trips: number }>();
    for (const m of ALL_MATERIAL_TYPES) {
      materialMap.set(m, { tons: 0, trips: 0 });
    }
    for (const d of deliveries) {
      const entry = materialMap.get(d.materialType)!;
      entry.tons += d.quantityTons;
      entry.trips += 1;
    }

    const byMaterial: MaterialBreakdownItem[] = ALL_MATERIAL_TYPES.map((materialType) => {
      const entry = materialMap.get(materialType)!;
      const tons = round1(entry.tons);
      return {
        materialType,
        totalTons: tons,
        tripCount: entry.trips,
        sharePercent: totalTons > 0 ? round1((tons / totalTons) * 100) : 0
      };
    });

    // Desglose por destino
    const destMap = new Map<string, { totalTons: number; tripCount: number }>();
    for (const d of deliveries) {
      const curr = destMap.get(d.destinationZone) ?? { totalTons: 0, tripCount: 0 };
      curr.totalTons += d.quantityTons;
      curr.tripCount += 1;
      destMap.set(d.destinationZone, curr);
    }
    const byDestination = Array.from(destMap.entries()).map(([destinationZone, val]) => ({
      destinationZone,
      totalTons: round1(val.totalTons),
      tripCount: val.tripCount
    }));

    // Serie temporal usando la estrategia del periodo (OCP)
    const bucketMap = new Map<
      string,
      { totalTons: number; tripCount: number; byMaterial: Record<MaterialType, number> }
    >();

    for (const d of deliveries) {
      const date = new Date(d.deliveredAt);
      const key = strategy.getBucketKey(date);
      let bucket = bucketMap.get(key);
      if (!bucket) {
        bucket = {
          totalTons: 0,
          tripCount: 0,
          byMaterial: { COBRE: 0, ORO: 0, HIERRO: 0, PLATA: 0, ESTERIL: 0 }
        };
        bucketMap.set(key, bucket);
      }
      bucket.totalTons += d.quantityTons;
      bucket.tripCount += 1;
      bucket.byMaterial[d.materialType] = round1(bucket.byMaterial[d.materialType] + d.quantityTons);
    }

    const timeline: TimelineBucketItem[] = Array.from(bucketMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([bucketKey, data]) => ({
        bucketKey,
        label: strategy.getBucketLabel(bucketKey),
        totalTons: round1(data.totalTons),
        tripCount: data.tripCount,
        byMaterial: data.byMaterial
      }));

    return {
      period,
      periodLabel: strategy.label,
      fromIso: window.fromIso,
      toIso: window.toIso,
      totalTons,
      totalTrips,
      averageTonsPerTrip,
      byMaterial,
      byDestination,
      timeline,
      deliveries,
      generatedAt: referenceDate.toISOString()
    };
  }

  public generateCongestionReport(
    period: ReportPeriod,
    filters?: { zone?: string; severity?: CongestionSeverity },
    referenceDate: Date = new Date()
  ): CongestionReport {
    const strategy = this.getPeriodStrategy(period);
    const window = strategy.getWindow(referenceDate);
    const events = this.congestionReader.findByFilter({
      fromIso: window.fromIso,
      toIso: window.toIso,
      zone: filters?.zone,
      severity: filters?.severity
    });

    const totalEvents = events.length;
    const activeEvents = events.filter((e) => e.status === 'ACTIVE').length;
    const resolvedEvents = totalEvents - activeEvents;
    const averageDelaySec =
      totalEvents > 0 ? Math.round(events.reduce((s, e) => s + e.estimatedDelaySec, 0) / totalEvents) : 0;
    const averageVehiclesInvolved =
      totalEvents > 0 ? round1(events.reduce((s, e) => s + e.vehicleCount, 0) / totalEvents) : 0;

    const bySeverity: Record<CongestionSeverity, number> = {
      LOW: 0,
      MEDIUM: 0,
      HIGH: 0,
      CRITICAL: 0
    };
    const byShift: Record<MiningShift, number> = {
      MANANA: 0,
      TARDE: 0,
      NOCHE: 0
    };

    const zoneStats = new Map<string, { count: number; totalDelay: number; totalSlope: number }>();
    const lightStats = new Map<string, { count: number; redCount: number }>();
    const hourStats = new Map<number, number>();

    for (const e of events) {
      bySeverity[e.severity] += 1;
      byShift[e.conditions.shift] += 1;

      const z = zoneStats.get(e.zone) ?? { count: 0, totalDelay: 0, totalSlope: 0 };
      z.count += 1;
      z.totalDelay += e.estimatedDelaySec;
      z.totalSlope += e.conditions.roadSlopePercent;
      zoneStats.set(e.zone, z);

      if (e.trafficLightId) {
        const l = lightStats.get(e.trafficLightId) ?? { count: 0, redCount: 0 };
        l.count += 1;
        if (e.conditions.trafficLightColor === 'RED') l.redCount += 1;
        lightStats.set(e.trafficLightId, l);
      }

      hourStats.set(e.conditions.hourOfDay, (hourStats.get(e.conditions.hourOfDay) ?? 0) + 1);
    }

    const byZone = Array.from(zoneStats.entries())
      .map(([zone, val]) => ({
        zone,
        count: val.count,
        avgDelaySec: Math.round(val.totalDelay / val.count),
        avgSlopePercent: round1(val.totalSlope / val.count)
      }))
      .sort((a, b) => b.count - a.count);

    const byTrafficLight = Array.from(lightStats.entries())
      .map(([trafficLightId, val]) => ({
        trafficLightId,
        count: val.count,
        redLightSharePercent: round1((val.redCount / val.count) * 100)
      }))
      .sort((a, b) => b.count - a.count);

    const peakHours = Array.from(hourStats.entries())
      .map(([hour, count]) => ({ hour, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 6);

    const preventiveInsights = this.buildPreventiveInsights(byZone, byTrafficLight, byShift, events);

    return {
      period,
      periodLabel: strategy.label,
      fromIso: window.fromIso,
      toIso: window.toIso,
      totalEvents,
      activeEvents,
      resolvedEvents,
      averageDelaySec,
      averageVehiclesInvolved,
      byZone,
      bySeverity,
      byShift,
      byTrafficLight,
      peakHours,
      preventiveInsights,
      events,
      generatedAt: referenceDate.toISOString()
    };
  }

  public exportMaterialReport(
    period: ReportPeriod,
    format: ExportFormat,
    materialFilter?: MaterialType
  ): ExportedArtifact {
    const exporter = this.getExporter(format);
    const report = this.generateMaterialReport(period, materialFilter);
    const rows = report.deliveries.map((d) => ({
      id_entrega: d.id,
      fecha_hora: d.deliveredAt,
      vehiculo_id: d.vehicleId,
      vehiculo: d.vehicleName,
      material: d.materialType,
      toneladas: d.quantityTons,
      origen: d.originZone,
      destino: d.destinationZone
    }));
    return exporter.exportRows(rows, {
      tipo: 'Reporte de Material Transportado',
      periodo: report.periodLabel,
      totalToneladas: report.totalTons,
      totalViajes: report.totalTrips
    });
  }

  public exportCongestionReport(
    period: ReportPeriod,
    format: ExportFormat,
    filters?: { zone?: string; severity?: CongestionSeverity }
  ): ExportedArtifact {
    const exporter = this.getExporter(format);
    const report = this.generateCongestionReport(period, filters);
    const rows = report.events.map((e) => ({
      id_evento: e.id,
      fecha_deteccion: e.detectedAt,
      fecha_resolucion: e.resolvedAt ?? 'ACTIVA',
      zona: e.zone,
      semaforo: e.trafficLightId ?? 'N/A',
      color_semaforo: e.conditions.trafficLightColor,
      modo_semaforo: e.conditions.trafficLightMode,
      severidad: e.severity,
      estado: e.status,
      camiones_involucrados: e.vehicleCount,
      vehiculos: e.vehicleIds.join(';'),
      velocidad_prom_kmh: e.averageSpeedKmh,
      demora_est_seg: e.estimatedDelaySec,
      pendiente_pct: e.conditions.roadSlopePercent,
      turno: e.conditions.shift,
      hora: e.conditions.hourOfDay,
      causa_principal: e.conditions.primaryCause,
      accion_preventiva: e.conditions.preventiveRecommendation
    }));
    return exporter.exportRows(rows, {
      tipo: 'Reporte de Congestiones y Condiciones Preventivas',
      periodo: report.periodLabel,
      totalEventos: report.totalEvents
    });
  }

  private buildPreventiveInsights(
    byZone: Array<{ zone: string; count: number; avgDelaySec: number; avgSlopePercent: number }>,
    byTrafficLight: Array<{ trafficLightId: string; count: number; redLightSharePercent: number }>,
    byShift: Record<MiningShift, number>,
    events: readonly CongestionEvent[]
  ): string[] {
    if (events.length === 0) {
      return ['No se registran congestiones en el periodo seleccionado; la operación fluye dentro de parámetros normales.'];
    }

    const insights: string[] = [];
    if (byZone.length > 0) {
      const top = byZone[0];
      insights.push(
        `Zona crítica: ${top.zone} concentra ${top.count} eventos (demora promedio ${top.avgDelaySec}s, pendiente ${top.avgSlopePercent}%). Priorizar reprogramación de despacho en este corredor.`
      );
    }
    if (byTrafficLight.length > 0) {
      const topLight = byTrafficLight[0];
      insights.push(
        `Semáforo de mayor impacto: ${topLight.trafficLightId} participó en ${topLight.count} incidentes (${topLight.redLightSharePercent}% en luz ROJA). Se recomienda calibrar su ciclo verde o habilitar pre-apertura ante colas de ≥2 camiones.`
      );
    }

    const dominantShift = (Object.entries(byShift) as Array<[MiningShift, number]>).sort((a, b) => b[1] - a[1])[0];
    if (dominantShift && dominantShift[1] > 0) {
      insights.push(
        `Turno de mayor incidencia: ${dominantShift[0]} (${dominantShift[1]} congestiones). Reforzar supervisión activa en Centro de Control durante esta ventana.`
      );
    }

    return insights;
  }

  private getPeriodStrategy(period: ReportPeriod): IPeriodGroupingStrategy {
    const strategy = this.periodStrategies.get(period);
    if (!strategy) {
      throw new Error(`Periodo de reporte no soportado: ${period}. Use day, week o month.`);
    }
    return strategy;
  }

  private getExporter(format: ExportFormat): IReportExporter {
    const exporter = this.exporters.get(format);
    if (!exporter) {
      throw new Error(`Formato de exportación no soportado: ${format}. Use json o csv.`);
    }
    return exporter;
  }
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

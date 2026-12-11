import { describe, expect, it } from 'vitest';
import { ReportGenerationService } from '../../src/services/report-generator/application/ReportGenerationService';
import {
  DailyPeriodStrategy,
  MonthlyPeriodStrategy,
  WeeklyPeriodStrategy
} from '../../src/services/report-generator/application/strategies/PeriodStrategies';
import {
  CsvReportExporter,
  JsonReportExporter
} from '../../src/services/report-generator/application/strategies/ReportExporters';
import { CongestionEvent } from '../../src/shared/domain/entities/CongestionEvent';
import { MaterialDelivery } from '../../src/shared/domain/entities/MaterialDelivery';
import { CongestionFilter, ICongestionReader } from '../../src/shared/domain/ports/ICongestionRepository';
import { DeliveryFilter, IDeliveryQueryReader } from '../../src/shared/domain/ports/IMaterialDeliveryRepository';

const sampleDeliveries: MaterialDelivery[] = [
  {
    id: 'D1',
    vehicleId: 'CAM-01',
    vehicleName: 'CAT 797F #01',
    materialType: 'COBRE',
    quantityTons: 220,
    originZone: 'Tajo Norte',
    destinationZone: 'Planta Chancadora',
    deliveredAt: '2026-12-03T10:00:00.000Z'
  },
  {
    id: 'D2',
    vehicleId: 'CAM-02',
    vehicleName: 'Komatsu #02',
    materialType: 'ORO',
    quantityTons: 180,
    originZone: 'Banco Oeste',
    destinationZone: 'Planta Chancadora',
    deliveredAt: '2026-12-01T12:00:00.000Z'
  },
  {
    id: 'D3',
    vehicleId: 'CAM-05',
    vehicleName: 'CAT 797F #05',
    materialType: 'ESTERIL',
    quantityTons: 250,
    originZone: 'Banco Oeste',
    destinationZone: 'Botadero Este',
    deliveredAt: '2026-11-15T12:00:00.000Z'
  }
];

const sampleCongestions: CongestionEvent[] = [
  {
    id: 'C1',
    zone: 'Intersección Central',
    trafficLightId: 'SEM-02',
    severity: 'HIGH',
    status: 'RESOLVED',
    vehicleCount: 3,
    vehicleIds: ['CAM-01', 'CAM-02', 'CAM-05'],
    averageSpeedKmh: 2.0,
    estimatedDelaySec: 150,
    detectionStrategy: 'RedLightQueueStrategy',
    conditions: {
      trafficLightColor: 'RED',
      trafficLightMode: 'AUTO',
      roadSlopePercent: 6.5,
      shift: 'MANANA',
      hourOfDay: 10,
      dayOfWeek: 'Jueves',
      primaryCause: 'Cola en SEM-02',
      preventiveRecommendation: 'Ampliar fase verde'
    },
    detectedAt: '2026-12-03T10:15:00.000Z',
    resolvedAt: '2026-12-03T10:17:30.000Z'
  }
];

const deliveryReader: IDeliveryQueryReader = {
  findByFilter: (filter?: DeliveryFilter) =>
    sampleDeliveries.filter((d) => {
      if (filter?.fromIso && d.deliveredAt < filter.fromIso) return false;
      if (filter?.toIso && d.deliveredAt > filter.toIso) return false;
      if (filter?.materialType && d.materialType !== filter.materialType) return false;
      return true;
    }),
  findRecent: () => sampleDeliveries
};

const congestionReader: ICongestionReader = {
  findById: (id) => sampleCongestions.find((c) => c.id === id),
  findActive: () => [],
  findByFilter: (filter?: CongestionFilter) =>
    sampleCongestions.filter((c) => {
      if (filter?.fromIso && c.detectedAt < filter.fromIso) return false;
      if (filter?.toIso && c.detectedAt > filter.toIso) return false;
      return true;
    })
};

describe('ReportGenerationService (OCP: PeriodStrategies & Exporters)', () => {
  const service = new ReportGenerationService(
    deliveryReader,
    congestionReader,
    [new DailyPeriodStrategy(), new WeeklyPeriodStrategy(), new MonthlyPeriodStrategy()],
    [new JsonReportExporter(), new CsvReportExporter()]
  );
  const refDate = new Date('2026-12-03T12:00:00.000Z');

  it('calcula correctamente toneladas por día, semana y mes', () => {
    const day = service.generateMaterialReport('day', undefined, refDate);
    const week = service.generateMaterialReport('week', undefined, refDate);
    const month = service.generateMaterialReport('month', undefined, refDate);

    expect(day.totalTons).toBe(220);
    expect(week.totalTons).toBe(400);
    expect(month.totalTons).toBe(650);
  });

  it('genera reporte de congestiones con hallazgos preventivos y exporta en CSV y JSON', () => {
    const cong = service.generateCongestionReport('month', undefined, refDate);
    expect(cong.totalEvents).toBe(1);
    expect(cong.byZone[0].zone).toBe('Intersección Central');
    expect(cong.preventiveInsights.length).toBeGreaterThanOrEqual(2);

    const csv = service.exportMaterialReport('month', 'csv');
    expect(csv.contentType).toContain('text/csv');
    expect(csv.content).toContain('id_entrega,fecha_hora');

    const json = service.exportCongestionReport('month', 'json');
    expect(json.contentType).toContain('application/json');
    expect(() => JSON.parse(json.content)).not.toThrow();
  });

  it('aplica el filtro de severidad también al exportar congestiones', () => {
    const filters: CongestionFilter[] = [];
    const filteredService = new ReportGenerationService(
      deliveryReader,
      {
        ...congestionReader,
        findByFilter: (filter) => {
          filters.push(filter ?? {});
          return [];
        }
      },
      [new DailyPeriodStrategy(), new WeeklyPeriodStrategy(), new MonthlyPeriodStrategy()],
      [new JsonReportExporter(), new CsvReportExporter()]
    );

    const exported = filteredService.exportCongestionReport('week', 'json', { severity: 'HIGH' });
    expect(filters[0].severity).toBe('HIGH');
    expect(JSON.parse(exported.content).totalRecords).toBe(0);
  });
});

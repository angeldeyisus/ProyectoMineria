import crypto from 'node:crypto';
import express, { Router } from 'express';
import { CongestionSeverity } from '../../../shared/domain/entities/CongestionEvent';
import { isValidMaterialType, MaterialType } from '../../../shared/domain/entities/MaterialDelivery';
import { IMessagePublisher } from '../../../shared/domain/ports/IMessagingPort';
import { MQTT_TOPICS, ProtocolTraceEvent } from '../../../shared/protocols/MqttTopics';
import { ReportGenerationService } from '../application/ReportGenerationService';
import { ExportFormat } from '../domain/IReportExporter';
import { ReportPeriod } from '../domain/IPeriodGroupingStrategy';
import { OperationalGrpcSnapshotClient } from './OperationalGrpcSnapshotClient';

function parsePeriod(raw: unknown): ReportPeriod {
  if (raw === 'day' || raw === 'week' || raw === 'month') {
    return raw;
  }
  return 'week';
}

function parseFormat(raw: unknown): ExportFormat {
  return raw === 'csv' ? 'csv' : 'json';
}

/**
 * Adaptador REST/HTTP del Generador de Reportes.
 * Implementa "Solicita reporte gerencial" (Diagrama 1) y "HTTP/TCP [Descarga de reportes]" (Diagrama 2).
 */
export function createReportHttpRouter(
  reportService: ReportGenerationService,
  grpcSnapshotClient: OperationalGrpcSnapshotClient,
  publisher?: IMessagePublisher
): Router {
  const router = express.Router();

  const emitRestTrace = (summary: string): void => {
    if (!publisher) return;
    const trace: ProtocolTraceEvent = {
      id: crypto.randomUUID(),
      protocol: 'REST',
      source: 'Dispositivo Gerencial',
      target: 'Generador de Reportes',
      summary,
      timestamp: new Date().toISOString()
    };
    void publisher.publish(MQTT_TOPICS.eventProtocolTrace, trace, { qos: 0 }).catch(() => undefined);
  };

  router.get('/health', (_req, res) => {
    res.json({
      service: 'report-generator',
      status: 'OK',
      protocols: ['REST-HTTP', 'gRPC-Client'],
      timestamp: new Date().toISOString()
    });
  });

  router.get('/api/reports/summary', async (_req, res) => {
    const dailyMaterials = reportService.generateMaterialReport('day');
    const weeklyMaterials = reportService.generateMaterialReport('week');
    const monthlyMaterials = reportService.generateMaterialReport('month');
    const monthlyCongestions = reportService.generateCongestionReport('month');
    const liveOperations = await grpcSnapshotClient.fetchSnapshot();

    emitRestTrace('GET /api/reports/summary · KPIs ejecutivos + snapshot gRPC');

    res.json({
      materials: {
        dayTons: dailyMaterials.totalTons,
        dayTrips: dailyMaterials.totalTrips,
        weekTons: weeklyMaterials.totalTons,
        weekTrips: weeklyMaterials.totalTrips,
        monthTons: monthlyMaterials.totalTons,
        monthTrips: monthlyMaterials.totalTrips
      },
      congestions: {
        monthTotal: monthlyCongestions.totalEvents,
        activeCount: monthlyCongestions.activeEvents,
        averageDelaySec: monthlyCongestions.averageDelaySec,
        topZone: monthlyCongestions.byZone[0]?.zone ?? 'Sin incidencias'
      },
      liveOperations,
      generatedAt: new Date().toISOString()
    });
  });

  router.get('/api/reports/materials', (req, res) => {
    const period = parsePeriod(req.query.period);
    const rawMat = typeof req.query.material === 'string' ? req.query.material.toUpperCase() : undefined;
    const materialFilter: MaterialType | undefined =
      rawMat && isValidMaterialType(rawMat) ? rawMat : undefined;

    const report = reportService.generateMaterialReport(period, materialFilter);
    emitRestTrace(`GET /api/reports/materials?period=${period} · ${report.totalTons}t (${report.totalTrips} viajes)`);
    res.json(report);
  });

  router.get('/api/reports/materials/export', (req, res) => {
    const period = parsePeriod(req.query.period);
    const format = parseFormat(req.query.format);
    const rawMat = typeof req.query.material === 'string' ? req.query.material.toUpperCase() : undefined;
    const materialFilter: MaterialType | undefined =
      rawMat && isValidMaterialType(rawMat) ? rawMat : undefined;

    const artifact = reportService.exportMaterialReport(period, format, materialFilter);
    emitRestTrace(`Descarga reporte material (${period}.${artifact.fileExtension})`);

    res.setHeader('Content-Type', artifact.contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="mvts-materiales-${period}.${artifact.fileExtension}"`
    );
    res.send(artifact.content);
  });

  router.get('/api/reports/congestions', (req, res) => {
    const period = parsePeriod(req.query.period);
    const zone = typeof req.query.zone === 'string' && req.query.zone.trim() ? req.query.zone : undefined;
    const severity =
      typeof req.query.severity === 'string' && req.query.severity.trim()
        ? (req.query.severity.toUpperCase() as CongestionSeverity)
        : undefined;

    const report = reportService.generateCongestionReport(period, { zone, severity });
    emitRestTrace(`GET /api/reports/congestions?period=${period} · ${report.totalEvents} eventos`);
    res.json(report);
  });

  router.get('/api/reports/congestions/export', (req, res) => {
    const period = parsePeriod(req.query.period);
    const format = parseFormat(req.query.format);
    const zone = typeof req.query.zone === 'string' && req.query.zone.trim() ? req.query.zone : undefined;
    const severity =
      typeof req.query.severity === 'string' && req.query.severity.trim()
        ? (req.query.severity.toUpperCase() as CongestionSeverity)
        : undefined;

    const artifact = reportService.exportCongestionReport(period, format, { zone, severity });
    emitRestTrace(`Descarga reporte congestiones (${period}.${artifact.fileExtension})`);

    res.setHeader('Content-Type', artifact.contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="mvts-congestiones-${period}.${artifact.fileExtension}"`
    );
    res.send(artifact.content);
  });

  return router;
}

import express, { Router } from 'express';
import { CongestionSeverity, CongestionStatus } from '../../../shared/domain/entities/CongestionEvent';
import { MINE_MAP_DIMENSIONS, MINE_NODES, MINE_ROADS } from '../../../shared/domain/value-objects/MineTopology';
import { CongestionAnalysisService } from '../application/CongestionAnalysisService';

export function createCongestionHttpRouter(analysisService: CongestionAnalysisService): Router {
  const router = express.Router();

  router.get('/health', (_req, res) => {
    res.json({
      service: 'congestion-engine',
      status: 'OK',
      protocols: ['MQTT-Subscriber', 'WebSocket-Server', 'gRPC-Client', 'REST-HTTP'],
      timestamp: new Date().toISOString()
    });
  });

  router.get('/api/topology', (_req, res) => {
    res.json({
      mapDimensions: MINE_MAP_DIMENSIONS,
      nodes: MINE_NODES,
      roads: MINE_ROADS
    });
  });

  router.get('/api/congestions', (req, res) => {
    const status = typeof req.query.status === 'string' ? (req.query.status.toUpperCase() as CongestionStatus) : undefined;
    const severity =
      typeof req.query.severity === 'string' ? (req.query.severity.toUpperCase() as CongestionSeverity) : undefined;
    const zone = typeof req.query.zone === 'string' ? req.query.zone : undefined;

    const events = analysisService.getCongestionHistory({ status, severity, zone });
    res.json({
      count: events.length,
      congestions: events
    });
  });

  router.get('/api/congestions/active', (_req, res) => {
    const active = analysisService.getActiveCongestions();
    res.json({
      count: active.length,
      congestions: active
    });
  });

  router.patch('/api/congestions/:id/resolve', async (req, res) => {
    const resolved = await analysisService.resolveCongestion(req.params.id);
    if (!resolved) {
      res.status(404).json({ error: `Congestión ${req.params.id} no encontrada` });
      return;
    }
    res.json({ congestion: resolved });
  });

  return router;
}

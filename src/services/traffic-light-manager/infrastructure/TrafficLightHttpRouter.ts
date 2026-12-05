import express, { Router } from 'express';
import { TrafficLightControlService } from '../application/TrafficLightControlService';

/**
 * Adaptador REST/HTTP del Gestor de Semáforos.
 * Implementa el flujo "Manda orden de cambio de luz" del Diagrama de Componentes.
 */
export function createTrafficLightHttpRouter(controlService: TrafficLightControlService): Router {
  const router = express.Router();

  router.get('/health', (_req, res) => {
    res.json({
      service: 'traffic-light-manager',
      status: 'OK',
      protocols: ['TCP-Socket-Server', 'gRPC-Server', 'MQTT-Publisher', 'REST-HTTP'],
      timestamp: new Date().toISOString()
    });
  });

  router.get('/api/traffic-lights', (_req, res) => {
    const trafficLights = controlService.getAllTrafficLights();
    res.json({
      count: trafficLights.length,
      trafficLights,
      timestamp: new Date().toISOString()
    });
  });

  router.get('/api/traffic-lights/history', (req, res) => {
    const trafficLightId = typeof req.query.trafficLightId === 'string' ? req.query.trafficLightId : undefined;
    const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 50)));
    const history = controlService.getStateHistory(trafficLightId, limit);
    res.json({ count: history.length, history });
  });

  router.get('/api/traffic-lights/:id', (req, res) => {
    const light = controlService.getTrafficLightById(req.params.id);
    if (!light) {
      res.status(404).json({ error: `Semáforo ${req.params.id} no encontrado` });
      return;
    }
    res.json(light);
  });

  router.put('/api/traffic-lights/:id/state', async (req, res) => {
    try {
      const { color, controlMode, requestedBy, reason } = req.body as {
        color?: string;
        controlMode?: string;
        requestedBy?: string;
        reason?: string;
      };

      if (!color) {
        res.status(400).json({ error: 'El campo "color" es obligatorio (GREEN, YELLOW o RED)' });
        return;
      }

      const result = await controlService.changeLightState({
        trafficLightId: req.params.id,
        targetColor: color.toUpperCase(),
        controlMode: controlMode?.toUpperCase() ?? 'MANUAL',
        requestedBy: requestedBy || 'OPERADOR_CENTRAL',
        reason: reason || 'Cambio de estado manual desde Estación Central',
        sourceProtocol: 'REST'
      });

      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Error actualizando semáforo';
      const status = message.includes('no encontrado') ? 404 : 400;
      res.status(status).json({ error: message });
    }
  });

  router.put('/api/traffic-lights/:id/mode', async (req, res) => {
    try {
      const { controlMode, requestedBy, reason } = req.body as {
        controlMode?: string;
        requestedBy?: string;
        reason?: string;
      };

      if (!controlMode) {
        res.status(400).json({ error: 'El campo "controlMode" es obligatorio (AUTO o MANUAL)' });
        return;
      }

      const updated = await controlService.setControlMode(
        req.params.id,
        controlMode.toUpperCase(),
        requestedBy || 'OPERADOR_CENTRAL',
        reason || `Cambio a modo ${controlMode.toUpperCase()}`
      );
      res.json({ trafficLight: updated });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Error cambiando modo';
      const status = message.includes('no encontrado') ? 404 : 400;
      res.status(status).json({ error: message });
    }
  });

  return router;
}

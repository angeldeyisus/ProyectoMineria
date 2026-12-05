import crypto from 'node:crypto';
import express, { Router } from 'express';
import { IMessagePublisher } from '../../../shared/domain/ports/IMessagingPort';
import { MQTT_TOPICS, ProtocolTraceEvent } from '../../../shared/protocols/MqttTopics';
import { MaterialDeliveryService } from '../application/MaterialDeliveryService';
import { VehicleTrackingService } from '../application/VehicleTrackingService';

/**
 * Adaptador REST/HTTP para el Gestor de Vehículos.
 * Atiende el flujo "Solicita ubicación de camiones" del Diagrama de Componentes.
 */
export function createVehicleHttpRouter(
  trackingService: VehicleTrackingService,
  deliveryService: MaterialDeliveryService,
  publisher: IMessagePublisher
): Router {
  const router = express.Router();

  router.get('/health', (_req, res) => {
    res.json({
      service: 'vehicle-manager',
      status: 'OK',
      protocols: ['MQTT-Subscriber', 'gRPC-Server', 'REST-HTTP'],
      timestamp: new Date().toISOString()
    });
  });

  router.get('/api/vehicles', (_req, res) => {
    const vehicles = trackingService.getAllVehicles();
    const trace: ProtocolTraceEvent = {
      id: crypto.randomUUID(),
      protocol: 'REST',
      source: 'Centro de Control',
      target: 'Gestor de Vehículos',
      summary: `GET /api/vehicles · ${vehicles.length} vehículos activos`,
      timestamp: new Date().toISOString()
    };
    void publisher.publish(MQTT_TOPICS.eventProtocolTrace, trace, { qos: 0 }).catch(() => undefined);

    res.json({
      count: vehicles.length,
      vehicles,
      timestamp: new Date().toISOString()
    });
  });

  router.get('/api/vehicles/:id', (req, res) => {
    const vehicle = trackingService.getVehicleById(req.params.id);
    if (!vehicle) {
      res.status(404).json({ error: `Vehículo ${req.params.id} no encontrado` });
      return;
    }
    res.json(vehicle);
  });

  router.get('/api/deliveries', (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 30)));
    const deliveries = deliveryService.getRecentDeliveries(limit);
    res.json({
      count: deliveries.length,
      deliveries
    });
  });

  return router;
}

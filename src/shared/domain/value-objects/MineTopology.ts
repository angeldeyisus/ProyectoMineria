import { Coordinates, mapXYToCoordinates } from './Coordinates';

export type MineNodeType = 'LOADING' | 'INTERSECTION' | 'UNLOADING';

export interface MineNode {
  readonly id: string;
  readonly name: string;
  readonly zone: string;
  readonly type: MineNodeType;
  readonly coordinates: Coordinates;
  readonly trafficLightId?: string;
}

export interface MineRoadSegment {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly name: string;
  readonly slopePercent: number;
  readonly maxSpeedKmh: number;
}

export interface MineRouteDefinition {
  readonly id: string;
  readonly name: string;
  readonly originNodeId: string;
  readonly destinationNodeId: string;
  readonly waypoints: readonly string[];
  readonly defaultMaterial: 'COBRE' | 'ORO' | 'HIERRO' | 'PLATA' | 'ESTERIL';
  readonly capacityRangeTons: readonly [number, number];
}

export const MINE_MAP_DIMENSIONS = {
  width: 1000,
  height: 640
} as const;

export const MINE_NODES: readonly MineNode[] = [
  {
    id: 'N_TAJO_NORTE',
    name: 'Tajo Norte (Extracción)',
    zone: 'Tajo Norte',
    type: 'LOADING',
    coordinates: mapXYToCoordinates(115, 130)
  },
  {
    id: 'N_BANCO_OESTE',
    name: 'Banco Oeste (Extracción)',
    zone: 'Banco Oeste',
    type: 'LOADING',
    coordinates: mapXYToCoordinates(100, 325)
  },
  {
    id: 'N_TAJO_SUR',
    name: 'Tajo Sur (Extracción)',
    zone: 'Tajo Sur',
    type: 'LOADING',
    coordinates: mapXYToCoordinates(130, 520)
  },
  {
    id: 'N_INT_NORTE',
    name: 'Cruce Rampa Norte',
    zone: 'Rampa Norte',
    type: 'INTERSECTION',
    coordinates: mapXYToCoordinates(345, 165),
    trafficLightId: 'SEM-01'
  },
  {
    id: 'N_INT_CENTRAL',
    name: 'Intersección Central',
    zone: 'Intersección Central',
    type: 'INTERSECTION',
    coordinates: mapXYToCoordinates(505, 325),
    trafficLightId: 'SEM-02'
  },
  {
    id: 'N_INT_SUR',
    name: 'Cruce Rampa Sur',
    zone: 'Rampa Sur',
    type: 'INTERSECTION',
    coordinates: mapXYToCoordinates(345, 495),
    trafficLightId: 'SEM-03'
  },
  {
    id: 'N_INT_PLANTA',
    name: 'Acceso Planta Chancadora',
    zone: 'Acceso Planta',
    type: 'INTERSECTION',
    coordinates: mapXYToCoordinates(720, 200),
    trafficLightId: 'SEM-04'
  },
  {
    id: 'N_INT_BOTADERO',
    name: 'Acceso Botadero Este',
    zone: 'Acceso Botadero',
    type: 'INTERSECTION',
    coordinates: mapXYToCoordinates(720, 465),
    trafficLightId: 'SEM-05'
  },
  {
    id: 'N_PLANTA',
    name: 'Planta Chancadora Principal',
    zone: 'Planta Chancadora',
    type: 'UNLOADING',
    coordinates: mapXYToCoordinates(895, 165)
  },
  {
    id: 'N_BOTADERO',
    name: 'Botadero Este (Desmonte)',
    zone: 'Botadero Este',
    type: 'UNLOADING',
    coordinates: mapXYToCoordinates(895, 490)
  }
];

export const MINE_ROADS: readonly MineRoadSegment[] = [
  { id: 'R1', from: 'N_TAJO_NORTE', to: 'N_INT_NORTE', name: 'Rampa Tajo Norte', slopePercent: 8.5, maxSpeedKmh: 34 },
  { id: 'R2', from: 'N_BANCO_OESTE', to: 'N_INT_CENTRAL', name: 'Corredor Oeste', slopePercent: 5.0, maxSpeedKmh: 38 },
  { id: 'R3', from: 'N_TAJO_SUR', to: 'N_INT_SUR', name: 'Rampa Tajo Sur', slopePercent: 9.2, maxSpeedKmh: 32 },
  { id: 'R4', from: 'N_INT_NORTE', to: 'N_INT_CENTRAL', name: 'Enlace Norte-Centro', slopePercent: 6.0, maxSpeedKmh: 35 },
  { id: 'R5', from: 'N_INT_SUR', to: 'N_INT_CENTRAL', name: 'Enlace Sur-Centro', slopePercent: 6.5, maxSpeedKmh: 35 },
  { id: 'R6', from: 'N_INT_NORTE', to: 'N_INT_PLANTA', name: 'Avenida Mineral Norte', slopePercent: 4.0, maxSpeedKmh: 40 },
  { id: 'R7', from: 'N_INT_CENTRAL', to: 'N_INT_PLANTA', name: 'Troncal Planta', slopePercent: 7.0, maxSpeedKmh: 36 },
  { id: 'R8', from: 'N_INT_CENTRAL', to: 'N_INT_BOTADERO', name: 'Troncal Botadero', slopePercent: 6.2, maxSpeedKmh: 36 },
  { id: 'R9', from: 'N_INT_SUR', to: 'N_INT_BOTADERO', name: 'Vía Desmonte Sur', slopePercent: 5.5, maxSpeedKmh: 38 },
  { id: 'R10', from: 'N_INT_PLANTA', to: 'N_PLANTA', name: 'Descarga Chancadora', slopePercent: 3.0, maxSpeedKmh: 28 },
  { id: 'R11', from: 'N_INT_BOTADERO', to: 'N_BOTADERO', name: 'Descarga Botadero', slopePercent: 4.5, maxSpeedKmh: 28 }
];

export const MINE_ROUTES: readonly MineRouteDefinition[] = [
  {
    id: 'ROUTE_COBRE_NORTE',
    name: 'Tajo Norte → Planta Chancadora (Cobre)',
    originNodeId: 'N_TAJO_NORTE',
    destinationNodeId: 'N_PLANTA',
    waypoints: ['N_TAJO_NORTE', 'N_INT_NORTE', 'N_INT_CENTRAL', 'N_INT_PLANTA', 'N_PLANTA'],
    defaultMaterial: 'COBRE',
    capacityRangeTons: [185, 240]
  },
  {
    id: 'ROUTE_ORO_OESTE',
    name: 'Banco Oeste → Planta Chancadora (Oro)',
    originNodeId: 'N_BANCO_OESTE',
    destinationNodeId: 'N_PLANTA',
    waypoints: ['N_BANCO_OESTE', 'N_INT_CENTRAL', 'N_INT_PLANTA', 'N_PLANTA'],
    defaultMaterial: 'ORO',
    capacityRangeTons: [140, 195]
  },
  {
    id: 'ROUTE_HIERRO_SUR',
    name: 'Tajo Sur → Planta Chancadora (Hierro)',
    originNodeId: 'N_TAJO_SUR',
    destinationNodeId: 'N_PLANTA',
    waypoints: ['N_TAJO_SUR', 'N_INT_SUR', 'N_INT_CENTRAL', 'N_INT_PLANTA', 'N_PLANTA'],
    defaultMaterial: 'HIERRO',
    capacityRangeTons: [210, 265]
  },
  {
    id: 'ROUTE_PLATA_DIRECTA',
    name: 'Tajo Norte → Planta Directa (Plata)',
    originNodeId: 'N_TAJO_NORTE',
    destinationNodeId: 'N_PLANTA',
    waypoints: ['N_TAJO_NORTE', 'N_INT_NORTE', 'N_INT_PLANTA', 'N_PLANTA'],
    defaultMaterial: 'PLATA',
    capacityRangeTons: [155, 210]
  },
  {
    id: 'ROUTE_ESTERIL_CENTRO',
    name: 'Banco Oeste → Botadero Este (Estéril)',
    originNodeId: 'N_BANCO_OESTE',
    destinationNodeId: 'N_BOTADERO',
    waypoints: ['N_BANCO_OESTE', 'N_INT_CENTRAL', 'N_INT_BOTADERO', 'N_BOTADERO'],
    defaultMaterial: 'ESTERIL',
    capacityRangeTons: [220, 290]
  },
  {
    id: 'ROUTE_ESTERIL_SUR',
    name: 'Tajo Sur → Botadero Este (Estéril)',
    originNodeId: 'N_TAJO_SUR',
    destinationNodeId: 'N_BOTADERO',
    waypoints: ['N_TAJO_SUR', 'N_INT_SUR', 'N_INT_BOTADERO', 'N_BOTADERO'],
    defaultMaterial: 'ESTERIL',
    capacityRangeTons: [200, 270]
  }
];

export function getMineNodeById(nodeId: string): MineNode {
  const node = MINE_NODES.find((n) => n.id === nodeId);
  if (!node) {
    throw new Error(`Nodo de mina no encontrado: ${nodeId}`);
  }
  return node;
}

export function getIntersectionByTrafficLightId(trafficLightId: string): MineNode | undefined {
  return MINE_NODES.find((n) => n.trafficLightId === trafficLightId);
}

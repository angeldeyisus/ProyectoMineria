/**
 * Value Object que representa la posición de un elemento en el mapa de la mina
 * (coordenadas proyectadas X/Y para renderizado cartográfico y GPS WGS84 simuladas).
 */
export interface Coordinates {
  readonly x: number;
  readonly y: number;
  readonly latitude: number;
  readonly longitude: number;
}

const MINE_ORIGIN_LAT = 30.985;
const MINE_ORIGIN_LON = -110.312;
const METERS_TO_DEG_LAT = 0.000018;
const METERS_TO_DEG_LON = 0.000021;

export function mapXYToCoordinates(x: number, y: number): Coordinates {
  return {
    x: Math.round(x * 100) / 100,
    y: Math.round(y * 100) / 100,
    latitude: Number((MINE_ORIGIN_LAT - y * METERS_TO_DEG_LAT).toFixed(6)),
    longitude: Number((MINE_ORIGIN_LON + x * METERS_TO_DEG_LON).toFixed(6))
  };
}

export function euclideanDistance(a: { x: number; y: number }, b: { x: number; y: number }): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.sqrt(dx * dx + dy * dy);
}

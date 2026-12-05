export type MaterialType = 'COBRE' | 'ORO' | 'HIERRO' | 'PLATA' | 'ESTERIL';

export const ALL_MATERIAL_TYPES: readonly MaterialType[] = [
  'COBRE',
  'ORO',
  'HIERRO',
  'PLATA',
  'ESTERIL'
];

export interface MaterialDelivery {
  readonly id: string;
  readonly vehicleId: string;
  readonly vehicleName: string;
  readonly materialType: MaterialType;
  readonly quantityTons: number;
  readonly originZone: string;
  readonly destinationZone: string;
  readonly deliveredAt: string;
}

export function isValidMaterialType(value: string): value is MaterialType {
  return (ALL_MATERIAL_TYPES as readonly string[]).includes(value);
}

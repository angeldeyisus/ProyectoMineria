import { CongestionEvent, CongestionSeverity, CongestionStatus } from '../entities/CongestionEvent';

export interface CongestionFilter {
  readonly fromIso?: string;
  readonly toIso?: string;
  readonly zone?: string;
  readonly severity?: CongestionSeverity;
  readonly status?: CongestionStatus;
}

/**
 * ISP: Puerto de escritura para el Motor de Congestiones y Alertas.
 */
export interface ICongestionWriter {
  save(event: CongestionEvent): void;
  markResolved(id: string, resolvedAt: string): CongestionEvent | undefined;
}

/**
 * ISP: Puerto de consulta para Alertas activas y Generador de Reportes Gerenciales.
 */
export interface ICongestionReader {
  findById(id: string): CongestionEvent | undefined;
  findActive(): CongestionEvent[];
  findByFilter(filter?: CongestionFilter): CongestionEvent[];
}

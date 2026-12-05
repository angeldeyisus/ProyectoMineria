export type ExportFormat = 'json' | 'csv';

export interface ExportedArtifact {
  readonly contentType: string;
  readonly fileExtension: string;
  readonly content: string;
}

/**
 * OCP (Open/Closed Principle): Estrategia de exportación de reportes gerenciales
 * ("Descarga de reportes" en el Diagrama de Despliegue).
 */
export interface IReportExporter {
  readonly format: ExportFormat;
  exportRows(rows: readonly Record<string, unknown>[], metadata?: Record<string, unknown>): ExportedArtifact;
}

export type ReportPeriod = 'day' | 'week' | 'month';

export interface DateWindow {
  readonly fromIso: string;
  readonly toIso: string;
}

/**
 * OCP (Open/Closed Principle): Estrategia de agrupación temporal para reportes gerenciales
 * (día, semana, mes). Agregar trimestre o año no modifica ReportGenerationService.
 */
export interface IPeriodGroupingStrategy {
  readonly period: ReportPeriod;
  readonly label: string;
  getWindow(referenceDate: Date): DateWindow;
  getBucketKey(date: Date): string;
  getBucketLabel(bucketKey: string): string;
}

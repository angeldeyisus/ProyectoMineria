import { DateWindow, IPeriodGroupingStrategy } from '../../domain/IPeriodGroupingStrategy';

/**
 * Agrupación diaria (últimas 24h / hoy por hora o bloques de 2h).
 */
export class DailyPeriodStrategy implements IPeriodGroupingStrategy {
  public readonly period = 'day' as const;
  public readonly label = 'Reporte Diario (Últimas 24 horas)';

  public getWindow(referenceDate: Date): DateWindow {
    const from = new Date(referenceDate.getTime() - 24 * 3_600_000);
    return {
      fromIso: from.toISOString(),
      toIso: referenceDate.toISOString()
    };
  }

  public getBucketKey(date: Date): string {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    const h = String(date.getHours()).padStart(2, '0');
    return `${y}-${m}-${d} ${h}:00`;
  }

  public getBucketLabel(bucketKey: string): string {
    return bucketKey.slice(11);
  }
}

/**
 * Agrupación semanal (últimos 7 días agrupados por fecha).
 */
export class WeeklyPeriodStrategy implements IPeriodGroupingStrategy {
  public readonly period = 'week' as const;
  public readonly label = 'Reporte Semanal (Últimos 7 días)';

  public getWindow(referenceDate: Date): DateWindow {
    const from = new Date(referenceDate.getTime() - 7 * 86_400_000);
    return {
      fromIso: from.toISOString(),
      toIso: referenceDate.toISOString()
    };
  }

  public getBucketKey(date: Date): string {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  public getBucketLabel(bucketKey: string): string {
    return bucketKey.slice(5);
  }
}

/**
 * Agrupación mensual (últimos 30 días agrupados por semana ISO).
 */
export class MonthlyPeriodStrategy implements IPeriodGroupingStrategy {
  public readonly period = 'month' as const;
  public readonly label = 'Reporte Mensual (Últimos 30 días)';

  public getWindow(referenceDate: Date): DateWindow {
    const from = new Date(referenceDate.getTime() - 30 * 86_400_000);
    return {
      fromIso: from.toISOString(),
      toIso: referenceDate.toISOString()
    };
  }

  public getBucketKey(date: Date): string {
    const startOfYear = new Date(date.getFullYear(), 0, 1);
    const dayOfYear = Math.floor((date.getTime() - startOfYear.getTime()) / 86_400_000);
    const weekNumber = Math.ceil((dayOfYear + startOfYear.getDay() + 1) / 7);
    return `${date.getFullYear()}-S${String(weekNumber).padStart(2, '0')}`;
  }

  public getBucketLabel(bucketKey: string): string {
    return bucketKey;
  }
}

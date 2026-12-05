import { ExportedArtifact, IReportExporter } from '../../domain/IReportExporter';

export class JsonReportExporter implements IReportExporter {
  public readonly format = 'json' as const;

  public exportRows(
    rows: readonly Record<string, unknown>[],
    metadata?: Record<string, unknown>
  ): ExportedArtifact {
    return {
      contentType: 'application/json; charset=utf-8',
      fileExtension: 'json',
      content: JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          metadata: metadata ?? {},
          totalRecords: rows.length,
          records: rows
        },
        null,
        2
      )
    };
  }
}

export class CsvReportExporter implements IReportExporter {
  public readonly format = 'csv' as const;

  public exportRows(rows: readonly Record<string, unknown>[]): ExportedArtifact {
    if (rows.length === 0) {
      return {
        contentType: 'text/csv; charset=utf-8',
        fileExtension: 'csv',
        content: 'sin_datos\n'
      };
    }

    const headers = Object.keys(rows[0]);
    const escapeCsv = (val: unknown): string => {
      const str = val === null || val === undefined ? '' : String(val);
      if (str.includes(',') || str.includes('"') || str.includes('\n')) {
        return `"${str.replace(/"/g, '""')}"`;
      }
      return str;
    };

    const lines = [
      headers.join(','),
      ...rows.map((row) => headers.map((h) => escapeCsv(row[h])).join(','))
    ];

    // BOM UTF-8 para compatibilidad directa con Excel en Windows
    return {
      contentType: 'text/csv; charset=utf-8',
      fileExtension: 'csv',
      content: `\uFEFF${lines.join('\n')}\n`
    };
  }
}

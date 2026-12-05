import { ILogger } from '../../domain/ports/ILogger';

export class ConsoleLogger implements ILogger {
  constructor(private readonly serviceName: string) {}

  public info(message: string, meta?: Record<string, unknown>): void {
    this.log('INFO', message, meta);
  }

  public warn(message: string, meta?: Record<string, unknown>): void {
    this.log('WARN', message, meta);
  }

  public error(message: string, meta?: Record<string, unknown>): void {
    this.log('ERROR', message, meta);
  }

  public debug(message: string, meta?: Record<string, unknown>): void {
    if (process.env.MVTS_DEBUG === 'true') {
      this.log('DEBUG', message, meta);
    }
  }

  private log(level: string, message: string, meta?: Record<string, unknown>): void {
    const ts = new Date().toISOString();
    const metaSuffix = meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : '';
    const line = `[${ts}] [${level}] [${this.serviceName}] ${message}${metaSuffix}`;
    if (level === 'ERROR') {
      console.error(line);
    } else if (level === 'WARN') {
      console.warn(line);
    } else {
      console.log(line);
    }
  }
}

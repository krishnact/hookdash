import type { LoggerOptions } from 'pino';
import type { LoggingConfig } from './types/index.js';

export const DEFAULT_LOGGING: LoggingConfig = {
  level: 'info',
  format: 'pretty',
  rotate: { size: '10m', frequency: 'daily', count: 7 },
};

const PRETTY_OPTIONS = {
  translateTime: 'SYS:HH:MM:ss',
  ignore: 'pid,hostname',
  singleLine: true,
  colorize: true,
};

/**
 * Pino options for the API and ingest processes.
 *
 * - `pretty` writes one human-readable line per event to stdout.
 * - `json` writes one JSON object per line to stdout.
 * - When `file` is set, the same events are also appended to a rotating file
 *   as JSON lines (size and/or daily/hourly rotation via pino-roll).
 */
export function buildFastifyLogger(logging: LoggingConfig = DEFAULT_LOGGING): LoggerOptions {
  const level = logging.level;
  const pretty = {
    target: 'pino-pretty',
    level,
    options: PRETTY_OPTIONS,
  };

  if (!logging.file) {
    if (logging.format === 'json') return { level };
    return { level, transport: { target: pretty.target, options: pretty.options } };
  }

  const roll = {
    target: 'pino-roll',
    level,
    options: {
      file: logging.file,
      frequency: logging.rotate.frequency,
      size: logging.rotate.size,
      mkdir: true,
      limit: { count: logging.rotate.count },
    },
  };

  if (logging.format === 'json') {
    return {
      level,
      transport: {
        targets: [
          { target: 'pino/file', level, options: { destination: 1 } },
          roll,
        ],
      },
    };
  }

  return {
    level,
    transport: {
      targets: [pretty, roll],
    },
  };
}

// Minimal JSON-lines logger. Callers must never pass passwords, JWTs, Authorization headers or payment tokens.
export const LOG_LEVELS = ["debug", "info", "warn", "error", "silent"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

type Fields = Record<string, unknown>;
export interface Logger {
  debug(msg: string, fields?: Fields): void;
  info(msg: string, fields?: Fields): void;
  warn(msg: string, fields?: Fields): void;
  error(msg: string, fields?: Fields): void;
}

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export function createLogger(level: LogLevel, sink: (line: string) => void = (l) => process.stdout.write(`${l}\n`)): Logger {
  const emit = (lv: Exclude<LogLevel, "silent">, msg: string, fields?: Fields) => {
    if (RANK[lv] < RANK[level]) return;
    sink(JSON.stringify({ time: new Date().toISOString(), level: lv, service: "gateway", msg, ...fields }));
  };
  return {
    debug: (m, f) => emit("debug", m, f),
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
  };
}

export const silentLogger: Logger = createLogger("silent");

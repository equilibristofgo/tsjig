import fs from "node:fs";

export type DiagnosticFields = Record<string, string | number | boolean | null | undefined>;

export function writeDiagnosticEvent(event: string, fields: DiagnosticFields = {}): void {
  const logPath = process.env.TSJIG_DIAGNOSTIC_LOG?.trim();
  if (!logPath) return;

  const line = `${JSON.stringify({ ...fields, timestamp: new Date().toISOString(), event })}\n`;
  try {
    fs.appendFileSync(logPath, line, { encoding: "utf-8", mode: 0o600 });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[TSJIG_DIAGNOSTIC_LOG] Unable to write log: ${message}\n`);
  }
}

/**
 * On hosting that stops an idle server, a scheduled call or the first staff request after a quiet spell waits for the
 * server to start. This line says where that wait goes. `code` is the time from process start until `main.ts` runs,
 * which is loading and compiling every module; `database` includes a hosted database waking from sleep.
 */
export function startupTimings(marks: { codeMs: number; databaseMs: number; appMs: number; listenMs: number }): string {
  const ms = (n: number) => Math.round(n);
  const total = marks.codeMs + marks.databaseMs + marks.appMs + marks.listenMs;
  return `Started in ${ms(total)} ms: code ${ms(marks.codeMs)} ms, database ${ms(marks.databaseMs)} ms, app ${ms(marks.appMs)} ms, listen ${ms(marks.listenMs)} ms`;
}

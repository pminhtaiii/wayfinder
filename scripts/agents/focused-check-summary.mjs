export function compactSummary(result = {}) {
  const { status, outcome, log, gate } = result;
  const exitCode = status === 'REUSED' ? 0 : gate?.exitCode;
  // Launch errors can be negative and Windows timeouts can have an OS termination code.
  const complete = gate?.status !== 'timed-out' && Number.isInteger(exitCode) && exitCode >= 0;
  const summary = complete
    ? { status, outcome, exitCode, outputOmitted: true }
    : { status: 'INCOMPLETE', outcome: 'failed', exitCode: null, outputOmitted: true };
  const line = JSON.stringify({ ...summary, log });
  if (Buffer.byteLength(line + '\n') <= 4096) return line;
  return JSON.stringify({ ...summary, logBase: '--receipt', logSuffix: '.log' });
}

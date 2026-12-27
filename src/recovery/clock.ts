/** Current value on the monotonic clock `RunDeadline` uses. */
export function monotonicNowMs(): number {
  return Number(process.hrtime.bigint()) / 1e6;
}

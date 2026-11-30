/** Minutes and seconds for the transport readouts, e.g. 75.4 -> "1:15". */
export const formatSeconds = (seconds: number): string => {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const minutes = Math.floor(safe / 60);
  return `${minutes}:${String(Math.floor(safe % 60)).padStart(2, "0")}`;
};

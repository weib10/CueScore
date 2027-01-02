export const APP_NAME = "CueScore";

export function pcConnectionError(fallback: string): string {
  return `${fallback}；請確認 PC 的「${APP_NAME}」還開著`;
}

/** The PC did not answer at all: it is off, or this device has lost its network. */
export class PcConnectionError extends Error {}

/**
 * Wait for `request` and, when it never reached the PC, fail in words that help. fetch then rejects with a TypeError in
 * the browser's own English ("Failed to fetch" in Chrome, "Load failed" in Safari). Give it the request alone: a
 * TypeError from the player's own code is a bug, not a lost connection.
 */
export async function reachPc<T>(request: Promise<T>, fallback: string): Promise<T> {
  try {
    return await request;
  } catch (reason) {
    throw reason instanceof TypeError ? new PcConnectionError(pcConnectionError(fallback)) : reason;
  }
}

/** `detail` follows the app's name on its line, where a layout's CSS shows it (the phone library names its instrument). */
export function BrandTitle({ heading, detail }: { heading: string; detail?: string }) {
  return (
    <>
      <div className="brand-mark" aria-hidden="true">♬</div>
      <div className="title-block"><p>{APP_NAME}{detail && <span className="brand-detail"> · {detail}</span>}</p><h1>{heading}</h1></div>
    </>
  );
}

export const APP_NAME = "CueScore";

export function pcConnectionError(fallback: string): string {
  return `${fallback}；請確認 PC 的「${APP_NAME}」還開著`;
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

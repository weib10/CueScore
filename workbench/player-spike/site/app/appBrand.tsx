export const APP_NAME = "CueScore";

export function pcConnectionError(fallback: string): string {
  return `${fallback}；請確認 PC 的「${APP_NAME}」還開著`;
}

export function BrandTitle({ heading }: { heading: string }) {
  return (
    <>
      <div className="brand-mark" aria-hidden="true">♬</div>
      <div className="title-block"><p>{APP_NAME}</p><h1>{heading}</h1></div>
    </>
  );
}

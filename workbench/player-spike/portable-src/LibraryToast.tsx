type LibraryToastProps = {
  text: string;
  visible: boolean;
};

/**
 * The confirmation after an action ("已改成「待練」"). It floats at the bottom of the screen,
 * takes no room in the layout, lets taps through and is hidden again by LibraryApp after a few
 * seconds, so it can never push a card away from under a finger (BUG-4). It stays mounted so
 * screen readers announce each new message. Holds no state.
 */
export function LibraryToast({ text, visible }: LibraryToastProps) {
  return (
    <div className={`library-toast${visible ? " show" : ""}`} role="status" aria-live="polite">
      {text && <><i aria-hidden="true">✓</i><span>{text}</span></>}
    </div>
  );
}

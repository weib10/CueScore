type ScreenAwakeTipProps = {
  onDismiss: () => void;
};

/**
 * The one-time tip that holding the screen awake failed, so the person should lengthen the auto-lock
 * themselves. It sits under the top bar, outside the control panel: on the iPad and phone that panel is
 * the drawer (closed, off screen and inert by default) and on the desktop it can be collapsed to a rail,
 * so a tip inside it would be used up without anyone seeing it. Holds no state.
 */
export function ScreenAwakeTip({ onDismiss }: ScreenAwakeTipProps) {
  return (
    <div className="player-message awake-tip" role="status">
      <span>請把自動鎖定調長</span>
      <button type="button" onClick={onDismiss}>知道了</button>
    </div>
  );
}

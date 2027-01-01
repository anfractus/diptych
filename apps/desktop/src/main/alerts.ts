/** A system notification at most this often. */
export const ALERT_GAP_MS = 3000;

export interface AlertSituation {
  /** The terminal is the one on screen. */
  shown: boolean;
  /** The window is in front of the user. */
  focused: boolean;
  /** The system can show notifications. */
  supported: boolean;
  /** When the last system notification went out, in ms. */
  lastAlert: number;
  now: number;
}

/**
 * How a program that finished, failed or needs the user is told about: in the
 * window, unless it is the terminal the user is looking at; and outside it, as
 * a system notification with its sound, only while the window is not in
 * front, and at most once every ALERT_GAP_MS.
 */
export function alertFor(s: AlertSituation): { notice: boolean; notification: boolean } {
  return {
    notice: !(s.shown && s.focused),
    notification: !s.focused && s.supported && s.now - s.lastAlert >= ALERT_GAP_MS,
  };
}

/**
 * The app's id, in one place for the app and its packaging (scripts/package.mjs).
 * On Windows the installer gives the Start menu shortcut this id, and the app
 * names itself with it: the system shows the app's notifications only when the
 * two match. It is also the app's bundle id on macOS. Once released, it stays.
 */
export const APP_ID = 'com.anfractus.diptych';

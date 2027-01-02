// Text from files, git and other machines, made safe to show: control
// characters become symbols, and nothing hidden or turned around stays.
import { safeText } from '@diptych/client/files/text.js';

export { safeText };

/** A line of a file. Tabs stay tabs; the page sets how wide they are. */
export function shownLine(line: string): string {
  return line.includes('\t') ? line.split('\t').map(safeText).join('\t') : safeText(line);
}

/** What a row of the file tree carries when it is dragged: its path. */
export const FILE_DRAG = 'application/x-diptych-path';

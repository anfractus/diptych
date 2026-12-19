import type { DownloadState, LibraryModel } from '@diptych/protocol/types.js';

/** About how much: "4.0 GB", "274 MB". */
export function sizeText(bytes: number): string {
  if (bytes >= 1e10) return `${Math.round(bytes / 1e9)} GB`;
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  return `${Math.round(bytes / 1e3)} KB`;
}

/** How far a download is, in percent; undefined until its size is known. */
export const percentOf = (d: DownloadState): number | undefined => (d.total ? Math.floor((100 * (d.completed ?? 0)) / d.total) : undefined);

/** Include downloads by name even before the extension lists them. */
export function libraryRows(models: LibraryModel[], downloads: DownloadState[]) {
  const asked = downloads.filter((d) => !models.some((m) => m.id === d.model))
    .map((d): LibraryModel => ({ id: d.model, label: d.model, installed: false }));
  return { here: models.filter((m) => m.installed), rest: [...asked, ...models.filter((m) => !m.installed)] };
}

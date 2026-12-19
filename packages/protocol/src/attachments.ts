// Files sent with a message: what may be sent, and how big.

/** Pictures the models read. Anything else is sent as text, if it is text. */
export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;

export const ATTACH_LIMITS = {
  /** Files in one message. */
  files: 8,
  /** One picture. */
  imageBytes: 5 * 1024 * 1024,
  /** One text file. */
  textBytes: 512 * 1024,
  /** Everything in one message. */
  totalBytes: 10 * 1024 * 1024,
} as const;

/** Names a file among a chat's files. */
export const ATTACHMENT_ID = /^[a-f0-9]{16}$/;

export const isImageType = (type: string): boolean => (IMAGE_TYPES as readonly string[]).includes(type);

/** Recognize the supported picture formats by their file headers. */
export function imageTypeOf(bytes: Uint8Array): (typeof IMAGE_TYPES)[number] | undefined {
  const starts = (header: number[], offset = 0) => bytes.length >= offset + header.length && header.every((b, i) => bytes[offset + i] === b);
  if (bytes.length > 8 && starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (bytes.length > 3 && starts([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (bytes.length > 6 && (starts([71, 73, 70, 56, 55, 97]) || starts([71, 73, 70, 56, 57, 97]))) return 'image/gif';
  if (bytes.length > 12 && starts([82, 73, 70, 70]) && starts([87, 69, 66, 80], 8)) return 'image/webp';
  return undefined;
}

/** A size for people: 820 B, 14 KB, 2.4 MB. */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  const mb = n / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

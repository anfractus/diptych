import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ATTACH_LIMITS, formatBytes, imageTypeOf, type AttachmentInput } from '@diptych/protocol';
import { safeText } from '@diptych/client/files/text.js';

export interface DraftAttachment extends AttachmentInput {
  size: number;
}

/** Read a snapshot of a local file. Paths never travel with the attachment. */
export function readAttachment(typed: string, drafts: readonly DraftAttachment[]): DraftAttachment {
  if (drafts.length >= ATTACH_LIMITS.files) throw new Error(`A message can carry up to ${ATTACH_LIMITS.files} files.`);
  const file = path.resolve(typed === '~' || /^~[\\/]/.test(typed) ? path.join(os.homedir(), typed.slice(1)) : typed);
  const name = safeText(path.basename(file)).slice(0, 200) || 'file';
  const remaining = ATTACH_LIMITS.totalBytes - drafts.reduce((sum, draft) => sum + draft.size, 0);
  const limit = Math.min(remaining, ATTACH_LIMITS.imageBytes);
  let bytes: Buffer;
  try {
    if (!fs.statSync(file).isFile()) throw new Error('not a file');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw new Error('not a file');
      if (stat.size > limit) throw new RangeError('too large');
      // Read at most one byte beyond the limit even if the file grows while being read.
      const buffer = Buffer.allocUnsafe(limit + 1);
      let size = 0;
      while (size < buffer.length) {
        const count = fs.readSync(fd, buffer, size, buffer.length - size, null);
        if (!count) break;
        size += count;
      }
      if (size > limit) throw new RangeError('too large');
      bytes = buffer.subarray(0, size);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    if (err instanceof RangeError) throw new Error(`${name} exceeds the remaining attachment limit of ${formatBytes(limit)}.`);
    throw new Error(`Could not read ${name} as a file on this computer.`);
  }
  const image = imageTypeOf(bytes);
  if (!image) {
    if (bytes.length > ATTACH_LIMITS.textBytes) throw new Error(`${name} is larger than ${formatBytes(ATTACH_LIMITS.textBytes)} for a text file.`);
    try {
      if (new TextDecoder('utf-8', { fatal: true }).decode(bytes).includes('\0')) throw new Error('binary');
    } catch {
      throw new Error(`${name} is not a supported picture or a UTF-8 text file.`);
    }
  }
  return { name, type: image ?? 'text/plain', data: bytes.toString('base64'), size: bytes.length };
}

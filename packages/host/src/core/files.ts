// Files sent with messages: checked here, kept beside their chat in
// `<chat id>.files/`, and read back for each request.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ATTACH_LIMITS, ATTACHMENT_ID, formatBytes, imageTypeOf, isImageType, paths, type Attachment, type AttachmentInput } from '@diptych/protocol';
import { ProviderError, type RequestFile } from './types.js';

/** The longest base64 text any one file could need. */
export const MAX_BASE64 = Math.ceil(ATTACH_LIMITS.imageBytes / 3) * 4;

const folder = (chatId: string) => path.join(paths.chats, `${chatId}.files`);

/** A file's name without its folders, or characters that hide or turn text around. */
export function cleanName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').trim();
  return clean.slice(0, 200) || 'file';
}

/** Media types kept for text files; any other text file is text/plain. */
const TEXT_TYPE = /^(text\/[a-z0-9.+-]{1,60}|application\/(json|ld\+json|xml|javascript|typescript|yaml|x-yaml|toml|x-sh|sql|x-python))$/;

export interface NewFile {
  meta: Attachment;
  bytes: Buffer;
}

const refuse = (message: string) => new ProviderError(message, 'bad_file');

/**
 * Checks the files of a message: pictures must be pictures, everything else
 * text, and none too big. The message says which file could not be sent.
 */
export function checkFiles(inputs: AttachmentInput[]): NewFile[] {
  if (inputs.length > ATTACH_LIMITS.files) throw refuse(`A message can carry up to ${ATTACH_LIMITS.files} files.`);
  let total = 0;
  return inputs.map((input) => {
    const name = cleanName(input.name);
    const bytes = Buffer.from(input.data, 'base64');
    // Buffer.from skips what is not base64; reading it back shows if anything was.
    if (bytes.toString('base64') !== input.data) throw refuse(`${name} could not be read.`);
    total += bytes.length;
    if (total > ATTACH_LIMITS.totalBytes) throw refuse(`The files come to more than ${formatBytes(ATTACH_LIMITS.totalBytes)} together.`);
    const type = input.type.trim().toLowerCase();
    const id = randomBytes(8).toString('hex');
    if (isImageType(type)) {
      if (bytes.length > ATTACH_LIMITS.imageBytes) throw refuse(`${name} is larger than ${formatBytes(ATTACH_LIMITS.imageBytes)}.`);
      if (imageTypeOf(bytes) !== type) throw refuse(`${name} is not the picture it says it is.`);
      return { meta: { id, name, type, size: bytes.length, kind: 'image' }, bytes };
    }
    if (type.startsWith('image/')) throw refuse(`${name}: only PNG, JPEG, WebP and GIF pictures can be sent.`);
    if (bytes.length > ATTACH_LIMITS.textBytes) throw refuse(`${name} is larger than ${formatBytes(ATTACH_LIMITS.textBytes)}.`);
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      text = '\0';
    }
    if (text.includes('\0')) throw refuse(`${name} is not a picture or a text file.`);
    return { meta: { id, name, type: TEXT_TYPE.test(type) ? type : 'text/plain', size: bytes.length, kind: 'text' }, bytes };
  });
}

export function saveFiles(chatId: string, files: NewFile[]): void {
  if (!files.length) return;
  const dir = folder(chatId);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of files) fs.writeFileSync(path.join(dir, f.meta.id), f.bytes, { mode: 0o600 });
}

/** A file's bytes, or undefined if it is gone. */
export function readFile(chatId: string, id: string): Buffer | undefined {
  if (!ATTACHMENT_ID.test(id)) return undefined;
  try {
    return fs.readFileSync(path.join(folder(chatId), id));
  } catch {
    return undefined;
  }
}

/** The files of a message, for a request; one that is gone is said to be. */
export function requestFiles(chatId: string, list: Attachment[]): RequestFile[] {
  return list.map((a) => {
    const data = readFile(chatId, a.id);
    if (data) return { name: a.name, type: a.type, kind: a.kind, data };
    return { name: a.name, type: 'text/plain', kind: 'text', data: Buffer.from('(This file is no longer available.)') };
  });
}

export function deleteFiles(chatId: string): void {
  fs.rmSync(folder(chatId), { recursive: true, force: true });
}

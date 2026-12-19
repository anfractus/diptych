// The extension catalog: reading it, and downloading an extension's files from
// it. Every file must match the SHA-256 the catalog gives for it, so what is
// installed is what was reviewed, wherever the files are kept.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { checkCatalog, downloadUrl, paths, type CatalogIndex, type CatalogSource } from '@diptych/protocol';
import { ProviderError } from '../core/types.js';

/** Where the catalog is kept. */
export const CATALOG_URL = 'https://raw.githubusercontent.com/Anfractus/diptych-extensions/main/index.json';

const MAX_INDEX = 4 * 1024 * 1024;
const INDEX_TIMEOUT_MS = 30_000;
const FILE_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 5;

const UNREACHABLE = 'The extension catalog could not be reached. Check your connection and try again.';

/** The catalog's address: `DIPTYCH_EXTENSIONS_INDEX` if set, and whether it is a test server on this computer. */
export function catalogAddress(): { url: string; loopback: boolean } {
  const given = process.env.DIPTYCH_EXTENSIONS_INDEX;
  if (!given) return { url: CATALOG_URL, loopback: false };
  try {
    // A test server on this computer may use plain http; anywhere else it must be https.
    const url = downloadUrl(given, true);
    return { url, loopback: new URL(url).protocol === 'http:' };
  } catch {
    throw new ProviderError('DIPTYCH_EXTENSIONS_INDEX must be an https address.', 'bad_catalog');
  }
}

/**
 * Fetches an address into memory, up to `max` bytes. Redirects are followed by
 * hand, so that every hop is checked to be https before anything is asked of it.
 */
async function fetchBytes(start: string, max: number, loopback: boolean, timeoutMs: number, version: string): Promise<Buffer> {
  const signal = AbortSignal.timeout(timeoutMs);
  let url = start;
  for (let hop = 0; ; hop++) {
    const res = await fetch(url, { redirect: 'manual', signal, headers: { 'user-agent': `Diptych/${version}` } });
    if (res.status >= 300 && res.status < 400) {
      const to = res.headers.get('location');
      await res.body?.cancel();
      if (!to || hop >= MAX_REDIRECTS) throw new Error(`too many redirects from ${start}`);
      url = downloadUrl(new URL(to, url).href, loopback);
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > max) {
      await res.body?.cancel();
      throw new Error('too large');
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.body ?? []) {
      size += chunk.byteLength;
      if (size > max) throw new Error('too large');
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
}

/** Reads the catalog. `skipped` says which entries were left out, and why. */
export async function fetchCatalog(version: string): Promise<{ index: CatalogIndex; skipped: string[] }> {
  const { url, loopback } = catalogAddress();
  let bytes: Buffer;
  try {
    bytes = await fetchBytes(url, MAX_INDEX, loopback, INDEX_TIMEOUT_MS, version);
  } catch {
    throw new ProviderError(UNREACHABLE, 'catalog_unreachable');
  }
  try {
    return checkCatalog(JSON.parse(bytes.toString('utf8')), { loopback });
  } catch {
    throw new ProviderError('The extension catalog could not be read. Try again later.', 'bad_catalog');
  }
}

/**
 * Downloads an entry's files into a new folder beside the installed extensions,
 * each checked against its size and SHA-256, and returns the folder. The caller
 * moves it in place or removes it.
 */
export async function downloadEntry(entry: CatalogSource, loopback: boolean, version: string): Promise<string> {
  fs.mkdirSync(paths.extensions, { recursive: true });
  const dir = path.join(paths.extensions, `.download-${randomBytes(6).toString('hex')}`);
  fs.mkdirSync(dir);
  try {
    for (const file of entry.files) {
      let bytes: Buffer;
      try {
        bytes = await fetchBytes(file.url, file.size, loopback, FILE_TIMEOUT_MS, version);
      } catch {
        throw new ProviderError(`${entry.name} could not be downloaded. Check your connection and try again.`, 'download_failed');
      }
      const sum = createHash('sha256').update(bytes).digest('hex');
      if (bytes.length !== file.size || sum !== file.sha256) {
        throw new ProviderError(`${entry.name} was not installed: its ${file.path} is not the file the catalog lists. Nothing was changed.`, 'download_mismatch');
      }
      const to = path.join(dir, ...file.path.split('/'));
      // The catalog's paths are checked already; this keeps them inside the folder whatever happens.
      if (!to.startsWith(dir + path.sep)) throw new ProviderError(`${entry.name} lists a file outside its folder.`, 'bad_catalog');
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, bytes, { flag: 'wx' });
    }
    return dir;
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

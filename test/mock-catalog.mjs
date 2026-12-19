// A stand-in for the extension catalog, on this computer: an index.json and the
// files it lists. Entries are made from the example extension under another id.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const sha = (b) => createHash('sha256').update(b).digest('hex');

/** The example extension as another one, `id` at `version`, as the catalog would serve it. */
export function packed(id, version) {
  const dir = path.join(repo, 'extensions', 'example', 'dist');
  const files = {};
  for (const name of fs.readdirSync(dir)) files[name] = fs.readFileSync(path.join(dir, name));
  const manifest = JSON.parse(files['extension.json']);
  files['extension.json'] = Buffer.from(JSON.stringify({ ...manifest, id, version, name: 'Test Echo' }));
  return files;
}

/** A catalog server on this computer: `index` is served as it is when asked, files from `files`. */
export async function startCatalog() {
  const s = { index: { schema: 1, extensions: [] }, files: new Map(), asked: [] };
  const server = http.createServer((q, r) => {
    s.asked.push(q.url);
    if (q.url === '/index.json') return r.end(typeof s.index === 'string' ? s.index : JSON.stringify(s.index));
    if (q.url.startsWith('/hop/')) {
      r.writeHead(302, { location: q.url.slice('/hop'.length) });
      return r.end();
    }
    if (q.url === '/away') {
      r.writeHead(302, { location: 'http://example.com/main.mjs' });
      return r.end();
    }
    const body = s.files.get(q.url);
    if (!body) {
      r.writeHead(404);
      return r.end();
    }
    r.end(body);
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  s.base = `http://127.0.0.1:${server.address().port}`;
  /** Serves an extension's files and returns its catalog entry. */
  s.entry = (id, version, over = {}) => {
    const files = packed(id, version);
    const list = Object.entries(files).map(([name, body]) => {
      s.files.set(`/${id}/${version}/${name}`, body);
      return { path: name, url: `${s.base}/${id}/${version}/${name}`, sha256: sha(body), size: body.length };
    });
    return { id, name: 'Test Echo', publisher: 'Tests', verified: false, description: 'Says it back.', version, license: 'Apache-2.0', mark: 'T', billing: 'local', auth: 'none', protocol: 1, files: list, ...over };
  };
  /** Serves a built extension's folder as it is, and returns its catalog entry. */
  s.serve = (dir, over = {}) => {
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'extension.json'), 'utf8'));
    const list = fs.readdirSync(dir).map((name) => {
      const body = fs.readFileSync(path.join(dir, name));
      s.files.set(`/${m.id}/${m.version}/${name}`, body);
      return { path: name, url: `${s.base}/${m.id}/${m.version}/${name}`, sha256: sha(body), size: body.length };
    });
    const p = m.provider;
    return { id: m.id, name: m.name, publisher: m.publisher, verified: true, description: m.description, version: m.version, license: m.license, mark: p.mark, billing: p.billing, auth: p.auth.type, protocol: m.protocol, files: list, ...over };
  };
  s.close = () => new Promise((res) => server.close(res));
  return s;
}

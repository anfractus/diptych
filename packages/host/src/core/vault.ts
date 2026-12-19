// Only a random encryption key goes into the operating system's vault. This
// keeps even large sign-in records within the vault's item size limits.
import { spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import path from 'node:path';
import { ProviderError } from './types.js';
import type { Credentials } from './types.js';

export const VAULT_SERVICE = 'Diptych';
const ID = /^[a-f0-9]{32}$/;
const KEY = /^[a-f0-9]{64}$/;

const WINDOWS = String.raw`
$ErrorActionPreference = 'Stop'
$data = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DiptychVault {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct Credential {
    public uint Flags, Type;
    public string TargetName, Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist, AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias, UserName;
  }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
  static extern bool CredWriteW(ref Credential credential, uint flags);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
  static extern bool CredReadW(string target, uint type, uint flags, out IntPtr pointer);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
  static extern bool CredDeleteW(string target, uint type, uint flags);
  [DllImport("advapi32.dll")]
  static extern void CredFree(IntPtr pointer);
  public static string Read(string target) {
    IntPtr pointer;
    if (!CredReadW(target, 1, 0, out pointer)) throw new Exception("Credential read failed");
    try {
      Credential c = (Credential)Marshal.PtrToStructure(pointer, typeof(Credential));
      if (c.CredentialBlobSize != 64) throw new Exception("Invalid credential");
      byte[] bytes = new byte[64];
      Marshal.Copy(c.CredentialBlob, bytes, 0, bytes.Length);
      return System.Text.Encoding.ASCII.GetString(bytes);
    } finally { CredFree(pointer); }
  }
  public static void Write(string target, string key) {
    byte[] bytes = System.Text.Encoding.ASCII.GetBytes(key);
    IntPtr pointer = Marshal.AllocHGlobal(bytes.Length);
    try {
      Marshal.Copy(bytes, 0, pointer, bytes.Length);
      Credential c = new Credential { Type=1, TargetName=target, CredentialBlobSize=(uint)bytes.Length,
        CredentialBlob=pointer, Persist=2, UserName="Diptych" };
      if (!CredWriteW(ref c, 0)) throw new Exception("Credential write failed");
    } finally {
      for (int i=0; i<bytes.Length; i++) Marshal.WriteByte(pointer, i, 0);
      Marshal.FreeHGlobal(pointer);
      Array.Clear(bytes, 0, bytes.Length);
    }
  }
  public static void Delete(string target) {
    if (!CredDeleteW(target, 1, 0) && Marshal.GetLastWin32Error()!=1168) throw new Exception("Credential delete failed");
  }
}
'@
switch ($data.operation) {
  'read' { [Console]::Write([DiptychVault]::Read($data.target)) }
  'write' { [DiptychVault]::Write($data.target, $data.key) }
  'delete' { [DiptychVault]::Delete($data.target) }
  default { throw 'Invalid operation' }
}
`;

export function vaultUnavailable(): ProviderError {
  return new ProviderError('Could not access your operating system’s credential store. Unlock it and restart Diptych. Your saved credentials have been kept.', 'credential_store');
}

function run(file: string, args: string[], input?: string): string {
  const result = spawnSync(file, args, {
    input, encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 64 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  // Neither the helper's output nor its error may be included in a message.
  if (result.error || result.status !== 0) throw vaultUnavailable();
  return result.stdout.trim();
}

export interface Vault {
  read(id: string): string;
  write(id: string, key: string): void;
  remove(id: string): void;
}

function operation(op: 'read' | 'write' | 'delete', id: string, key?: string): string {
  if (!ID.test(id) || (op === 'write' && (!key || !KEY.test(key)))) throw vaultUnavailable();
  const target = `${VAULT_SERVICE}/${id}`;
  if (process.platform === 'win32') {
    const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS, 'utf16le').toString('base64')], JSON.stringify({ operation: op, target, key }));
  }
  if (process.platform === 'darwin') {
    const flags = ['-s', VAULT_SERVICE, '-a', id];
    if (op === 'read') return run('/usr/bin/security', ['find-generic-password', ...flags, '-w']);
    if (op === 'delete') return run('/usr/bin/security', ['delete-generic-password', ...flags]);
    // Interactive mode accepts commands on stdin. Both id and key are validated
    // hex strings; the key never appears in process arguments.
    run('/usr/bin/security', ['-i'], `add-generic-password -s Diptych -a ${id} -w ${key}\n`);
    return '';
  }
  if (process.platform === 'linux') {
    const attrs = ['application', VAULT_SERVICE, 'id', id];
    if (op === 'read') return run('secret-tool', ['lookup', ...attrs]);
    if (op === 'delete') return run('secret-tool', ['clear', ...attrs]);
    return run('secret-tool', ['store', '--label=Diptych credential encryption key', ...attrs], key);
  }
  throw vaultUnavailable();
}

export const systemVault: Vault = {
  read: (id) => operation('read', id),
  write: (id, key) => { operation('write', id, key); },
  remove: (id) => { operation('delete', id); },
};

export interface EncryptedCredentials {
  vault: 1;
  id: string;
  nonce: string;
  tag: string;
  data: string;
}

export interface CredentialKey { id: string; bytes: Buffer }

export function createKey(vault: Vault): CredentialKey {
  const id = randomBytes(16).toString('hex');
  const bytes = randomBytes(32);
  const value = bytes.toString('hex');
  try {
    vault.write(id, value);
    if (vault.read(id) !== value) throw vaultUnavailable();
  } catch {
    try { vault.remove(id); } catch { /* An unused key is harmless. */ }
    throw vaultUnavailable();
  }
  return { id, bytes };
}

export function encryptCredentials(credentials: Credentials, key: CredentialKey): EncryptedCredentials {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key.bytes, nonce);
  cipher.setAAD(Buffer.from(`diptych:v1:${key.id}`));
  const data = Buffer.concat([cipher.update(JSON.stringify(credentials), 'utf8'), cipher.final()]);
  return { vault: 1, id: key.id, nonce: nonce.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

export function decryptCredentials(raw: Record<string, unknown>, vault: Vault): { credentials: Credentials; key: CredentialKey } {
  try {
    if (raw.vault !== 1 || typeof raw.id !== 'string' || !ID.test(raw.id)) throw vaultUnavailable();
    if (typeof raw.nonce !== 'string' || typeof raw.tag !== 'string' || typeof raw.data !== 'string') throw vaultUnavailable();
    const saved = vault.read(raw.id);
    if (!KEY.test(saved)) throw vaultUnavailable();
    const key = { id: raw.id, bytes: Buffer.from(saved, 'hex') };
    const nonce = Buffer.from(raw.nonce, 'base64');
    const tag = Buffer.from(raw.tag, 'base64');
    if (nonce.length !== 12 || tag.length !== 16) throw vaultUnavailable();
    const decipher = createDecipheriv('aes-256-gcm', key.bytes, nonce, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(`diptych:v1:${key.id}`));
    decipher.setAuthTag(tag);
    const credentials = JSON.parse(Buffer.concat([decipher.update(Buffer.from(raw.data, 'base64')), decipher.final()]).toString('utf8'));
    if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) throw vaultUnavailable();
    return { credentials, key };
  } catch {
    throw vaultUnavailable();
  }
}

// The ChatGPT extension: chat on the ChatGPT plan you already pay for, signed in
// with Sign in with ChatGPT. Requests go from this computer straight to OpenAI.
// Diptych keeps each account's sign-in apart; the id of this computer
// (ext_agent_host_id) is the same for all of them and outlives signing out.
import { randomUUID } from 'node:crypto';
import { ExtensionError, pipe, serve, type AccountStatus, type Secrets } from '@diptych/extension';
import { listPlanModels, streamResponses } from '@diptych/openai-common/responses.js';
import { ensureFresh, login, logout, type ChatGptRecord } from './siwc.js';

/** A sign-in, or after signing out just the id of this computer. */
const record = (s: Secrets): Partial<ChatGptRecord> | undefined =>
  typeof s.client_id === 'string' || typeof s.ext_agent_host_id === 'string' ? (s as Partial<ChatGptRecord>) : undefined;
const signedIn = (r: Partial<ChatGptRecord> | undefined): r is ChatGptRecord => typeof r?.client_id === 'string' && typeof r.access_token === 'string';

/** What the sign-in means for chatting: only a plan that may be used here is ready. */
export function statusOf(r: Partial<ChatGptRecord> | undefined): AccountStatus {
  // A session that ended keeps its account, to sign in to again.
  if (!r?.access_token) return r?.email ? { configured: false, account: r.email, detail: 'Your ChatGPT session ended. Sign in again.' } : { configured: false };
  return {
    configured: Boolean(r.planUsage),
    account: r.email,
    detail: r.planUsage ? 'Plan usage is on.' : 'Plan usage was not allowed. Sign in again and allow it.',
  };
}

const asSecrets = (r: ChatGptRecord) => r as unknown as Secrets;

serve({
  async models({ secrets, save }) {
    const rec = record(secrets);
    if (!signedIn(rec)) return [];
    const fresh = await ensureFresh(rec, (r) => save(asSecrets(r), statusOf(r)));
    return listPlanModels(fresh.access_token!);
  },
  async chat(c) {
    const rec = record(c.secrets);
    if (!rec?.client_id) throw new ExtensionError('You are not connected to ChatGPT. Sign in with /login chatgpt.', 'not_signed_in');
    const fresh = await ensureFresh(rec as ChatGptRecord, (r) => c.save(asSecrets(r), statusOf(r)));
    if (!fresh.planUsage) {
      throw new ExtensionError('You are signed in, but plan usage was not allowed. Sign in again with /login chatgpt and approve it.', 'no_plan_scope');
    }
    await pipe(streamResponses(fresh.access_token!, c, c.signal, 'ChatGPT'), c);
  },
  async signIn({ secrets, add, signal, open }) {
    const prev = record(secrets);
    // A stable id for this computer, made once and kept with every account.
    const hostId = prev?.ext_agent_host_id ?? `urn:uuid:${randomUUID()}`;
    // Signing in again to this account, or to another one: then the person picks it in the browser.
    const existing = !add && typeof prev?.client_id === 'string' ? (prev as ChatGptRecord) : undefined;
    const rec = await login({ hostId, existing, onUrl: open, signal });
    // Each registration has a client_id of its own; the person is who tells one account from another,
    // so adding an account kept already replaces it (and Diptych signs the old registration out).
    return { secrets: asSecrets(rec), status: statusOf(rec), key: rec.sub ?? rec.client_id };
  },
  async signOut({ secrets }) {
    const rec = record(secrets);
    if (typeof rec?.client_id !== 'string' || (!rec.access_token && !rec.email)) throw new ExtensionError('You are not connected to ChatGPT.', 'not_signed_in');
    const { revoked } = await logout(rec as ChatGptRecord);
    // The account is forgotten; only the id of this computer stays.
    const next = { ext_agent_host_id: rec.ext_agent_host_id };
    return { secrets: next as Secrets, status: statusOf(next), revoked };
  },
});

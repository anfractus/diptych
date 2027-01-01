import type { AccountStatus, Effort, Secrets, Settings, Usage, ChatMessage } from '@diptych/protocol';

export type {
  Chat,
  ChatMessage,
  Effort,
  LocalCurrency,
  ModelInfo,
  ProviderId,
  Role,
  Settings,
  Usage,
} from '@diptych/protocol';

/** Settings as stored on disk. */
export interface StoredSettings extends Settings {
  /** A per-machine id older versions made for Sign in with ChatGPT; kept, no longer used. */
  hostId?: string;
}

/** An extension's key or sign-in, and what it means for the account. */
export interface ExtensionSecrets {
  secrets?: Secrets;
  status?: AccountStatus;
  /** For an extension that takes several accounts: the id of the one above, in use, and its key. */
  account?: string;
  key?: string;
  /** The other accounts signed in to it. */
  others?: SavedAccount[];
}

/** One of the accounts of an extension that takes several. */
export interface SavedAccount {
  account: string;
  key?: string;
  secrets: Secrets;
  status?: AccountStatus;
}

/** Keys and sign-ins, by extension, held in memory by the service. */
export interface Credentials {
  extensions?: Record<string, ExtensionSecrets>;
}

export type StreamEvent =
  | { type: 'reasoning'; text: string }
  | { type: 'text'; text: string }
  /** `model` names the model that wrote the reply, when another one took over. */
  | { type: 'usage'; usage: Usage; costUsd?: number; model?: string };

/** A file of a message, read from disk for a request. */
export interface RequestFile {
  name: string;
  type: string;
  kind: 'image' | 'text';
  data: Buffer;
}

/** A message as sent to a model, with its files. */
export interface RequestMessage extends ChatMessage {
  files?: RequestFile[];
}

export interface StreamRequest {
  model: string;
  messages: RequestMessage[];
  system?: string;
  thinking: boolean;
  effort: Effort;
}

export class ProviderError extends Error {
  constructor(message: string, public code?: string, public status?: number) {
    super(message);
    this.name = 'ProviderError';
  }
}

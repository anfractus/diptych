/** Names the extension that brings a provider's models, such as "anfractus.claude". */
export type ProviderId = string;

export type Role = 'user' | 'assistant';

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** Input tokens served from the provider's cache (where supported). */
  cachedInputTokens?: number;
  reasoningTokens?: number;
}

/** A file sent with a message. Its bytes are kept beside the chat, not in it. */
export interface Attachment {
  /** Names the file among the chat's files (ATTACHMENT_ID). */
  id: string;
  /** The file's name, without folders. */
  name: string;
  /** Its media type, such as image/png or text/plain. */
  type: string;
  size: number;
  /** Pictures go to the model as pictures; text files as text. */
  kind: 'image' | 'text';
}

/** A file to send with a message: its name, type and bytes in base64. */
export interface AttachmentInput {
  name: string;
  type: string;
  data: string;
}

export interface ChatMessage {
  role: Role;
  content: string;
  /** Files sent with a user's message. */
  attachments?: Attachment[];
  reasoning?: string;
  provider?: ProviderId;
  model?: string;
  usage?: Usage;
  /** Estimated cost in USD. Empty for requests billed to a subscription. */
  costUsd?: number;
  error?: string;
  createdAt: string;
}

export interface Chat {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: ChatMessage[];
}

/** What the chat list needs to know about a chat. */
export interface ChatSummary {
  id: string;
  title: string;
  updatedAt: string;
}

export interface ModelInfo {
  id: string;
  label: string;
  provider: ProviderId;
  /** Does the model support a thinking (reasoning) mode? */
  thinking?: boolean;
  /** Can it read pictures? Unknown when not set. */
  images?: boolean;
  note?: string;
}

export type Effort = 'low' | 'high' | 'max';

/** A second currency to show costs in: 1 USD = `rate` units of `code`. */
export interface LocalCurrency {
  code: string;
  rate: number;
}

export interface Settings {
  /** The extension chats use; empty until one is added. */
  provider: ProviderId;
  model: string;
  thinking: boolean;
  effort: Effort;
  systemPrompt: string;
  /** When set, costs are also shown in this currency. */
  currency?: LocalCurrency;
  /** A monthly spending limit in USD, to see the month's costs against. */
  budget?: number;
}

/** A change to the settings. `null` turns the local currency or the budget off. */
export type SettingsPatch = Partial<Omit<Settings, 'currency' | 'budget'>> & { currency?: LocalCurrency | null; budget?: number | null };

/** Replies on one day with one model: counts and costs, never any text. */
export interface UsageRow {
  /** The day, in the service's time zone: YYYY-MM-DD. */
  day: string;
  provider: ProviderId;
  model: string;
  replies: number;
  inputTokens: number;
  outputTokens: number;
  /** Estimated cost in USD; 0 for replies billed to a subscription. */
  costUsd: number;
}

/** Usage over every saved chat, by day and model. */
export interface RecentUsageRow {
  provider: ProviderId;
  model: string;
  fiveHours: number;
  sevenDays: number;
  /** Recorded costs, when available. */
  costUsd?: number;
}

export interface UsageSummary {
  /** Today, in the service's time zone: YYYY-MM-DD. */
  today: string;
  rows: UsageRow[];
  /** Rolling windows of input plus output tokens in saved chats. */
  recent?: RecentUsageRow[];
}

/** How an extension's account is set up. */
export type ExtensionAuth =
  /** With an API key, made at `keyUrl`. */
  | { type: 'apiKey'; keyUrl?: string }
  /** By signing in in the browser; with `multipleAccounts`, to several accounts, one of them in use at a time. */
  | { type: 'signin'; label: string; multipleAccounts?: boolean }
  /** Nothing to set up, as for models on this computer. */
  | { type: 'none' };

/** Whether an extension is ready to chat. Never holds keys or tokens. */
export interface AccountStatus {
  configured: boolean;
  /** The account signed in. */
  account?: string;
  /** One line about the account, such as "Plan usage is on." */
  detail?: string;
  /** A page that helps, such as where keys are made. */
  link?: string;
}

/** How an extension's replies are paid for: per token, by a subscription, or not at all. */
export type Billing = 'api' | 'plan' | 'local';

/** An installed extension, as apps see it. Never holds keys or tokens. */
export interface ExtensionInfo {
  id: string;
  name: string;
  publisher: string;
  version: string;
  description: string;
  license: string;
  /** The letter on its tile in lists and menus. */
  mark: string;
  billing: Billing;
  auth: ExtensionAuth;
  /** Can its models think before they answer? */
  thinking: boolean;
  /** Does it download models to this computer? */
  downloads: boolean;
  /** Added from a folder, not from the catalog: nobody has reviewed it. */
  local: boolean;
  /** A newer version in the catalog, for one installed from it. */
  update?: string;
  /** The account in use. */
  status: AccountStatus;
  /** For an extension that takes several accounts: every account signed in to it, in a steady order. */
  accounts?: AccountEntry[];
}

/** One of the accounts of an extension that takes several. Never holds keys or tokens. */
export interface AccountEntry {
  /** Names it in `login.start`, `logout` and `accounts.use`. */
  id: string;
  /** The account, such as an e-mail address. */
  account?: string;
  configured: boolean;
  detail?: string;
  /** The one replies are written with. */
  active: boolean;
}

/** An extension in the catalog, as apps see it. */
export interface CatalogEntry {
  id: string;
  name: string;
  publisher: string;
  /** Its publisher is Anfractus, or one Anfractus has checked. */
  verified: boolean;
  description: string;
  version: string;
  license: string;
  mark: string;
  billing: Billing;
  auth: ExtensionAuth['type'];
  /** Where to read more about it. */
  homepage?: string;
  /** Written for another version of Diptych, so it cannot be installed here. */
  unsupported?: 'newer' | 'older';
}

export interface Catalog {
  entries: CatalogEntry[];
  /** When the catalog was read. */
  fetchedAt: string;
}

/** A model an extension can download to this computer. */
export interface LibraryModel {
  /** The name it is downloaded by, such as "qwen3.5:4b". */
  id: string;
  label: string;
  /** About how much it downloads, in bytes; what it takes on disk once it is here. */
  bytes?: number;
  /** About how much memory a computer needs to run it well, in GB. */
  memoryGb?: number;
  license?: string;
  licenseUrl?: string;
  /** Where to read about it. */
  page?: string;
  thinking?: boolean;
  images?: boolean;
  note?: string;
  /** False for installed models that can only be managed, not used for chat. */
  chat?: boolean;
  /** Is it on this computer? */
  installed: boolean;
}

/** A model being downloaded, or one that just stopped downloading. */
export interface DownloadState {
  extension: string;
  model: string;
  /** What it is doing, in a few words. */
  status: string;
  /** Bytes so far, and in all, once they are known. */
  completed?: number;
  total?: number;
  state: 'downloading' | 'done' | 'failed' | 'stopped';
  /** Why it failed. */
  message?: string;
}

/** The models an extension can download, and the ones it is downloading. */
export interface Library {
  models: LibraryModel[];
  downloads: DownloadState[];
  /** Where to find other models to download by name. */
  moreUrl?: string;
}

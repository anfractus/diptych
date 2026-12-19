// The models offered to download: open models that run well on an ordinary
// computer, smallest first. Sizes are about what Ollama downloads; memory is
// about what a computer needs to run the model well.
import type { ExtensionLibraryModel } from '@diptych/extension';

const GB = 1_000_000_000;
const APACHE = 'https://www.apache.org/licenses/LICENSE-2.0';
const MIT = 'https://opensource.org/license/mit';
const GEMMA = 'https://ai.google.dev/gemma/docs/gemma_4_license';
const LLAMA = 'https://github.com/meta-llama/llama-models/blob/main/models/llama3_2/LICENSE';

type Pick = Omit<ExtensionLibraryModel, 'installed' | 'page'>;

const page = (id: string) => `https://ollama.com/library/${id.slice(0, id.indexOf(':'))}`;

const PICKS: Pick[] = [
  { id: 'llama3.2:1b', label: 'Llama 3.2 1B', bytes: 1.3 * GB, memoryGb: 8, license: 'Llama 3.2 Community License', licenseUrl: LLAMA, note: 'tiny, for older computers' },
  { id: 'llama3.2:3b', label: 'Llama 3.2 3B', bytes: 2.0 * GB, memoryGb: 8, license: 'Llama 3.2 Community License', licenseUrl: LLAMA, note: 'small and quick' },
  { id: 'ministral-3:3b', label: 'Ministral 3 3B', bytes: 3.0 * GB, memoryGb: 8, license: 'Apache-2.0', licenseUrl: APACHE, images: true, note: 'small, reads pictures' },
  { id: 'qwen3.5:4b', label: 'Qwen 3.5 4B', bytes: 4.0 * GB, memoryGb: 8, license: 'Apache-2.0', licenseUrl: APACHE, thinking: true, images: true, note: 'a good first model' },
  { id: 'deepseek-r1:8b', label: 'DeepSeek R1 8B', bytes: 5.2 * GB, memoryGb: 16, license: 'MIT', licenseUrl: MIT, thinking: true, note: 'thinks before it answers' },
  { id: 'ministral-3:8b', label: 'Ministral 3 8B', bytes: 6.0 * GB, memoryGb: 16, license: 'Apache-2.0', licenseUrl: APACHE, images: true },
  { id: 'qwen3.5:9b', label: 'Qwen 3.5 9B', bytes: 7.6 * GB, memoryGb: 16, license: 'Apache-2.0', licenseUrl: APACHE, thinking: true, images: true, note: 'a good all-rounder' },
  { id: 'gemma4:12b', label: 'Gemma 4 12B', bytes: 8.0 * GB, memoryGb: 16, license: 'Apache-2.0', licenseUrl: GEMMA, thinking: true, images: true },
  { id: 'deepseek-r1:14b', label: 'DeepSeek R1 14B', bytes: 9.0 * GB, memoryGb: 16, license: 'MIT', licenseUrl: MIT, thinking: true },
  { id: 'ministral-3:14b', label: 'Ministral 3 14B', bytes: 9.1 * GB, memoryGb: 16, license: 'Apache-2.0', licenseUrl: APACHE, images: true },
  { id: 'gemma4:e4b', label: 'Gemma 4 E4B', bytes: 9.5 * GB, memoryGb: 16, license: 'Apache-2.0', licenseUrl: GEMMA, thinking: true, images: true, note: 'made to run well on laptops' },
  { id: 'gpt-oss:20b', label: 'gpt-oss 20B', bytes: 14 * GB, memoryGb: 16, license: 'Apache-2.0', licenseUrl: APACHE, thinking: true, note: 'thinks at three levels' },
  { id: 'gemma4:26b', label: 'Gemma 4 26B', bytes: 19 * GB, memoryGb: 32, license: 'Apache-2.0', licenseUrl: GEMMA, thinking: true, images: true },
  { id: 'qwen3.5:27b', label: 'Qwen 3.5 27B', bytes: 20 * GB, memoryGb: 32, license: 'Apache-2.0', licenseUrl: APACHE, thinking: true, images: true, note: 'the strongest here' },
];

export const LIBRARY: readonly Omit<ExtensionLibraryModel, 'installed'>[] = PICKS.map((m) => ({ ...m, page: page(m.id) }));

/** Where to find every model Ollama has. */
export const MORE_URL = 'https://ollama.com/library';

/** "llama3.2" and "llama3.2:latest" are the same model. */
export const fullName = (name: string): string => (/:[^/]*$/.test(name) ? name : `${name}:latest`);

/** The name a model from the list goes by, such as "Qwen 3.5 4B". */
export function labelOf(name: string): string | undefined {
  const full = fullName(name);
  return LIBRARY.find((m) => m.id === full)?.label;
}

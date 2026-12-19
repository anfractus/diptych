import { serve } from '@diptych/extension';
import { localProvider } from '@diptych/local-common/local.js';

serve(localProvider({
  name: 'LM Studio',
  base: process.env.DIPTYCH_LMSTUDIO_BASE_URL ?? 'http://127.0.0.1:1234',
  link: 'https://lmstudio.ai/download',
  startHint: 'Open Developer in LM Studio, start the local server and load a chat model.',
  kind: 'lmstudio',
}));

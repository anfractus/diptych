import { serve } from '@diptych/extension';
import { localProvider } from '@diptych/local-common/local.js';

serve(localProvider({
  name: 'llama.cpp',
  base: process.env.DIPTYCH_LLAMACPP_BASE_URL ?? 'http://127.0.0.1:8080',
  link: 'https://github.com/ggml-org/llama.cpp',
  startHint: 'Start llama-server with a chat model.',
  kind: 'llamacpp',
}));

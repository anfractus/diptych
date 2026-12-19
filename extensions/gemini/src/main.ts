import { serve } from '@diptych/extension';
import { chat, listModels } from './gemini.js';

serve({ models: ({ secrets }) => listModels(secrets), chat });

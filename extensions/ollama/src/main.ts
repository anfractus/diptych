// The Ollama extension: open models that run on this computer, through Ollama.
// Nothing to set up and nothing to pay; models are downloaded from here.
import { serve } from '@diptych/extension';
import { chat, download, library, listModels, removeModel, status } from './ollama.js';

serve({
  status: () => status(),
  models: () => listModels(),
  chat,
  library: () => library(),
  download,
  removeModel: ({ model }) => removeModel(model),
});

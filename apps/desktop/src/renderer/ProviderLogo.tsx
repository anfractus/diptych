/** Built-in artwork is keyed by extension id so third-party extensions keep their own mark. */
const providers = new Set(['chatgpt', 'openai', 'claude', 'deepseek', 'gemini', 'llamacpp', 'lmstudio', 'ollama'].map((name) => 'anfractus.' + name));

export function ProviderLogo({ id, mark, className = 'pmark' }: { id?: string; mark: string; className?: string }) {
  const known = id && providers.has(id);
  return (
    <span className={className} aria-hidden="true">
      {known ? <img className="provider-art" src={`./providers/${id.slice('anfractus.'.length)}.png`} alt="" /> : mark}
    </span>
  );
}

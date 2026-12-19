import { ProviderLogo } from './ProviderLogo.js';
import { useEffect, useState } from 'react';
import { LEGACY_PROVIDERS, providerLook } from '@diptych/protocol/extension.js';
import type { ChatSummary, ExtensionInfo, UsageSummary } from '@diptych/protocol/types.js';
import { api } from './api.js';
import { PulseIcon } from './icons.js';
import { compact, usd } from './usage.js';

/** Shared by the status bar and Home, refreshed as rolling windows move. */
export function useUsage(chats: ChatSummary[], ready: boolean): UsageSummary | null {
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!ready) return;
    let live = true;
    api.chat.call('usage.summary', {}).then(
      (u) => live && setUsage(u),
      () => live && setUsage(null),
    );
    return () => { live = false; };
  }, [chats, ready, tick]);
  useEffect(() => {
    const again = () => setTick((t) => t + 1);
    const timer = setInterval(again, 60_000);
    window.addEventListener('focus', again);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', again);
    };
  }, []);
  return ready ? usage : null;
}

export function UsageBar({ usage, extensions, selected }: { usage: UsageSummary | null; extensions: ExtensionInfo[]; selected: string }) {
  const rows = usage?.recent;
  const ids = [...new Set([...extensions.filter((e) => e.status.configured).map((e) => e.id), ...(rows ?? []).map((r) => r.provider)])];
  ids.sort((a, b) => Number(b === selected) - Number(a === selected));
  return (
    <footer className="usage-bar" aria-label="Diptych token usage">
      <button className="usage-label" type="button" onClick={() => api.openSettings('overview')} title="Open usage overview">
        <PulseIcon /> Diptych usage
      </button>
      {!rows ? <span className="usage-empty">Usage unavailable</span> : !ids.length ? <span className="usage-empty">No usage yet</span> : null}
      {ids.map((id) => {
        const models = (rows ?? []).filter((r) => r.provider === id);
        const five = models.reduce((n, r) => n + r.fiveHours, 0);
        const week = models.reduce((n, r) => n + r.sevenDays, 0);
        const costs = models.filter((r) => r.costUsd !== undefined);
        const cost = costs.reduce((n, r) => n + (r.costUsd ?? 0), 0);
        const look = providerLook(id, extensions);
        const extension = extensions.find((e) => e.id === id);
        const link = extension?.billing === 'plan' && Object.values(LEGACY_PROVIDERS).find((p) => p.id === id)?.usageUrl;
        const details = models.map((r) => `${r.model || 'Unknown model'}: ${r.fiveHours.toLocaleString('en')} / ${r.sevenDays.toLocaleString('en')} tokens`).join('\n');
        const title = `${look.name} · Diptych tokens in the last 5 hours / 7 days${rows ? `\n${five.toLocaleString('en')} / ${week.toLocaleString('en')} tokens` : ''}${details ? `\n${details}` : ''}`;
        return (
          <div className="usage-provider" key={id}>
            <button type="button" className="usage-count" title={title} onClick={() => api.openSettings('overview')}>
              <ProviderLogo className="usage-mark" id={id} mark={look.mark} /><strong>{look.name}</strong>
              <span>5h <b>{rows ? compact(five) : '—'}</b></span>
              <span>7d <b>{rows ? compact(week) : '—'}</b> tokens</span>
              {extension?.billing === 'api' && costs.length > 0 && <span title="Recorded cost in the last 7 days">· {usd(cost)}</span>}
            </button>
            {link && <button type="button" className="usage-manage" onClick={() => api.openLink(link)} title="Open official account usage settings">Manage usage ↗</button>}
          </div>
        );
      })}
    </footer>
  );
}

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Text, useInput } from 'ink';
import chalk from 'chalk';
import type { ExtensionInfo, Library } from '@diptych/protocol';
import type { ServiceLink } from '@diptych/client/service.js';
import { libraryRows, percentOf, sizeText } from '@diptych/client/models.js';
import { cut } from '../files/text.js';

interface Props {
  ext: ExtensionInfo;
  link: ServiceLink;
  width: number;
  height: number;
  onClose: () => void;
  onChoose: (model: string) => void;
  flash: (message: string, tone: 'ok' | 'error') => void;
}

/** Keep the selected model in view as downloads finish and move up the list. */
export function ModelLibrary({ ext, link, width, height, onClose, onChoose, flash }: Props) {
  const [lib, setLib] = useState<Library>();
  const [error, setError] = useState('');
  const [selected, select] = useState('');
  const [confirm, setConfirm] = useState('');
  const [deleting, setDeleting] = useState(false);
  const seq = useRef(0);
  const id = ext.id;
  const load = useCallback(async () => {
    const n = ++seq.current;
    try {
      if (ext.auth.type === 'none') {
        const list = await link.call('extensions.check', { id });
        const status = list.find((e) => e.id === id)?.status;
        if (!status?.configured) throw new Error(status?.detail ?? 'Not ready. Try again.');
      }
      const l = await link.call('extensions.library', { id });
      if (n !== seq.current) return;
      setLib(l);
      setError('');
    } catch (err) {
      if (n === seq.current) setError((err as Error).message);
    }
  }, [link, id, ext.auth.type]);

  useEffect(() => {
    const off = link.on('extensions.progress', (d) => {
      if (d.extension !== id) return;
      if (d.state !== 'downloading') return void load();
      setLib((l) => l && { ...l, downloads: [...l.downloads.filter((x) => x.model !== d.model), d] });
    });
    const status = link.onStatus((s) => { if (s === 'back') void load(); });
    void load();
    return () => {
      seq.current++;
      off();
      status();
    };
  }, [link, id, load]);

  const downloads = lib?.downloads ?? [];
  const { here, rest } = libraryRows(lib?.models ?? [], downloads);
  const models = [...here, ...rest];
  const index = Math.max(0, models.findIndex((m) => m.id === selected));
  const model = models[index];
  const active = downloads.find((d) => d.model === model?.id);

  useInput((input, key) => {
    if (key.ctrl) return;
    if (key.escape && confirm) return setConfirm('');
    if (key.escape || input === 'q') return onClose();
    setConfirm('');
    if (deleting) return;
    if (input === 'r') return void load();
    if (!model || error) return;
    if (key.upArrow || key.downArrow) {
      const next = index + (key.downArrow ? 1 : -1);
      return select(models[next]?.id ?? model.id);
    }
    const params = { id, model: model.id };
    const fail = (err: Error) => flash(err.message, 'error');
    if (active) {
      if (input === 's' || key.return) void link.call('extensions.cancelDownload', params).catch(fail);
      return;
    }
    if (key.return) {
      if (model.installed) {
        if (model.chat === false) return flash('This model cannot chat.', 'error');
        return onChoose(model.id);
      }
      select(model.id);
      void link.call('extensions.download', params).catch(fail);
    } else if (model.installed && (input === 'x' || key.delete)) {
      if (confirm !== model.id) return setConfirm(model.id);
      setDeleting(true);
      void link.call('extensions.removeModel', params).then((l) => {
        seq.current++;
        setLib(l);
        flash(`Deleted ${model.label}.`, 'ok');
      }, fail).finally(() => setDeleting(false));
    }
  });

  const action = () => {
    if (error || !model) return 'r reload';
    if (deleting) return 'Deleting…';
    if (active) return 's stop';
    if (!model.installed) return 'enter download';
    if (confirm === model.id) return 'x again to delete';
    return model.chat === false ? 'no chat · x delete' : 'enter chat · x delete';
  };
  const out = [chalk.bold.cyan(cut(`${ext.name} · Models`, width))];
  const room = Math.max(1, height - 3);
  const start = Math.max(0, Math.min(index - Math.floor(room / 2), models.length - room));
  if (error) out.push(chalk.red(cut(error, width)));
  else if (!models.length) out.push(chalk.gray(lib ? 'No models listed.' : 'Reading models…'));
  else for (const m of models.slice(start, start + room)) {
    const d = downloads.find((x) => x.model === m.id);
    const pct = d && percentOf(d);
    const state = d ? `${d.status}${pct === undefined ? '' : ' ' + pct + '%'}` : m.installed ? 'Installed' : m.bytes ? sizeText(m.bytes) : 'Download';
    const line = cut(`${m === model ? '›' : ' '} ${state}  ${m.label}${m.label === m.id ? '' : ' · ' + m.id}`, width);
    out.push(m === model ? chalk.inverse(line) : d ? chalk.cyan(line) : m.installed ? chalk.green(line) : line);
  }
  if (model && height > 3) {
    const facts = [model.memoryGb && `${model.memoryGb} GB memory`, model.license, model.note].filter(Boolean).join(' · ');
    out.push(chalk.gray(cut(facts || model.id, width)));
  }
  out.push(chalk.cyan(cut(`${action()} · esc back${error || !model ? '' : ' · r reload'}`, width)));
  return <Text>{out.slice(0, height).join('\n')}</Text>;
}

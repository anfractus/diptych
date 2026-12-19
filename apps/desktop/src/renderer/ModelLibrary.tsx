// The models an extension downloads to this computer: the ones here, the ones
// to download, and the downloads under way.
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { DownloadState, ExtensionInfo, Library, LibraryModel } from '@diptych/protocol/types.js';
import { libraryRows, percentOf, sizeText } from '@diptych/client/models.js';
import type { Tone } from '../shared/api.js';
import { api } from './api.js';
import { Card } from './cards.js';
import { ChipIcon, DownloadIcon, ToneIcon } from './icons.js';

function Progress({ d }: { d: DownloadState }) {
  const pct = percentOf(d);
  const words = [d.status, d.total ? `${sizeText(d.completed ?? 0)} of ${sizeText(d.total)}` : '', pct === undefined ? '' : `${pct}%`].filter(Boolean).join(' · ');
  return (
    <div className="lib-progress">
      <div className={`lib-track${pct === undefined ? ' waiting' : ''}`} role="progressbar" aria-label={`Downloading ${d.model}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <span style={pct === undefined ? undefined : { width: `${pct}%` }} />
      </div>
      <span className="lib-progress-text">{words}</span>
    </div>
  );
}

interface RowProps {
  ext: ExtensionInfo;
  m: LibraryModel;
  d?: DownloadState;
  onDownload: (model: string) => void;
  onStop: (model: string) => void;
  onDelete: (model: string) => Promise<void>;
  onChat: (model: string) => void;
}

function ModelRow({ ext, m, d, onDownload, onStop, onDelete, onChat }: RowProps) {
  const [confirm, setConfirm] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const ready = ext.status.configured;
  const facts = [m.note, m.bytes ? (m.installed ? sizeText(m.bytes) : `${sizeText(m.bytes)} download`) : undefined, m.memoryGb && !m.installed ? `${m.memoryGb} GB of memory` : undefined].filter(Boolean).join(' · ');
  return (
    <li className="lib-row" aria-label={m.label}>
      <div className="lib-main">
        <div className="lib-name">
          <span className="lib-label">{m.label}</span>
          {m.label !== m.id ? <code className="lib-id">{m.id}</code> : null}
        </div>
        <div className="lib-facts">
          {facts ? <span>{facts}</span> : null}
          {m.thinking ? <span className="pill">Thinks</span> : null}
          {m.images ? <span className="pill">Reads pictures</span> : null}
          {m.license ? (
            m.licenseUrl ? (
              <button type="button" className="text-link lib-license" title="Read its license" onClick={() => m.licenseUrl && api.openLink(m.licenseUrl)}>
                {m.license}
              </button>
            ) : (
              <span className="lib-license">{m.license}</span>
            )
          ) : null}
        </div>
        {d ? <Progress d={d} /> : null}
      </div>
      <div className="lib-actions">
        {d ? (
          <button type="button" className="secondary small" onClick={() => onStop(m.id)}>
            Stop
          </button>
        ) : m.installed ? (
          <>
            {m.chat === false ? <span className="pill">No chat</span> : (
              <button type="button" className="secondary small" disabled={!ready} onClick={() => onChat(m.id)}>
                New chat
              </button>
            )}
            {confirm ? (
              <button
                type="button"
                className="danger small"
                onMouseLeave={() => setConfirm(false)}
                onClick={() => {
                  setConfirm(false);
                  setDeleting(true);
                  void onDelete(m.id).finally(() => setDeleting(false));
                }}
              >
                Delete it?
              </button>
            ) : (
              <button type="button" className="secondary small" disabled={deleting || !ready} title={`Delete ${m.label} from this computer`} onClick={() => setConfirm(true)}>
                {deleting ? 'Deleting…' : 'Delete'}
              </button>
            )}
          </>
        ) : (
          <button type="button" className="primary small" disabled={!ready} title={ready ? undefined : ext.status.detail} onClick={() => onDownload(m.id)}>
            <DownloadIcon size={14} />
            Download
          </button>
        )}
      </div>
    </li>
  );
}

interface Props {
  ext: ExtensionInfo;
  /** Downloads under way, for every extension. */
  downloads: DownloadState[];
  /** Changes when a download ends, to read the list again. */
  tick: number;
  onNotice: (text: string, tone: Tone) => void;
  /** Downloads the service knows of, such as ones started before this window opened. */
  onDownloads: (id: string, list: DownloadState[]) => void;
  onChat: (model: string) => void;
}

export function ModelLibrary({ ext, downloads, tick, onNotice, onDownloads, onChat }: Props) {
  const [lib, setLib] = useState<Library | null>(null);
  const [error, setError] = useState<string>();
  const [name, setName] = useState('');
  const ready = ext.status.configured;

  const request = useRef(0);
  const load = useCallback(() => {
    const seq = ++request.current;
    api.chat.call('extensions.library', { id: ext.id }).then(
      (l) => {
        if (seq !== request.current) return;
        setLib(l);
        setError(undefined);
        onDownloads(ext.id, l.downloads);
      },
      (err: Error) => seq === request.current && setError(err.message),
    );
  }, [ext.id, onDownloads]);
  useEffect(() => {
    load();
    return () => { request.current++; };
  }, [load, tick, ready]);

  const download = (model: string) =>
    api.chat.call('extensions.download', { id: ext.id, model }).then(
      () => true,
      (err: Error) => {
        onNotice(err.message, 'error');
        return false;
      },
    );
  const stop = (model: string) => void api.chat.call('extensions.cancelDownload', { id: ext.id, model }).catch((err: Error) => onNotice(err.message, 'error'));
  const remove = (model: string) => {
    const label = lib?.models.find((x) => x.id === model)?.label ?? model;
    return api.chat.call('extensions.removeModel', { id: ext.id, model }).then(
      (l) => {
        request.current++;
        setLib(l);
        onNotice(`Deleted ${label} from this computer.`, 'ok');
      },
      (err: Error) => onNotice(err.message, 'error'),
    );
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const model = name.trim();
    if (model) void download(model).then((ok) => ok && setName(''));
  };

  const mine = downloads.filter((d) => d.extension === ext.id);
  const { here, rest } = libraryRows(lib?.models ?? [], mine);
  const row = (m: LibraryModel) => (
    <ModelRow key={m.id} ext={ext} m={m} d={mine.find((d) => d.model === m.id)} onDownload={(id) => void download(id)} onStop={stop} onDelete={remove} onChat={onChat} />
  );

  return (
    <Card
      icon={<ChipIcon />}
      title="Models"
      className="lib-card"
      extra={
        lib?.moreUrl ? (
          <button type="button" className="text-link" onClick={() => lib.moreUrl && api.openLink(lib.moreUrl)}>
            Find more models
          </button>
        ) : null
      }
    >
      {error ? (
        <p className="ext-note">
          <ToneIcon tone="error" />
          {error}
        </p>
      ) : null}
      {!lib && !error ? <p className="lib-empty">Reading the models…</p> : null}
      {lib ? (
        <>
          <h4 className="ext-section">On this computer</h4>
          {here.length ? <ul className="lib-list">{here.map(row)}</ul> : <p className="lib-empty">{ready ? 'Download a model to start chatting on this computer.' : 'None yet.'}</p>}
          <h4 className="ext-section">To download</h4>
          <ul className="lib-list">{rest.map(row)}</ul>
          <form className="lib-byname" onSubmit={submit}>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Model name, such as qwen3.5:9b"
              aria-label="Model name"
              spellCheck={false}
              maxLength={200}
            />
            <button type="submit" className="secondary" disabled={!ready || !name.trim()}>
              <DownloadIcon size={14} />
              Download
            </button>
          </form>
        </>
      ) : null}
    </Card>
  );
}

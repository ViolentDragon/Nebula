import { useState } from 'react';
import { IPC } from '../shared/ipc-contract';
import { GITHUB_VOD_PRESETS, ONLINE_PRESETS, type OnlineImportResult } from '../shared/online-sources';
import type { OnlineSourceConfig, OnlineVideoSection, StorageSource } from '../shared/types';
import { call, Icon } from './ui';

export function GitHubPresetList({ initiallyOpen = false }: { initiallyOpen?: boolean }) {
  return <details className="online-source__presets" open={initiallyOpen}>
    <summary>查看 GitHub 清单</summary>
    <ul>{GITHUB_VOD_PRESETS.map(({ config, name }) => <li key={config.url}>{name}</li>)}</ul>
  </details>;
}

export function OnlineSourceForm({ submitting, setSubmitting, onCreated, onImported }: {
  submitting: boolean;
  setSubmitting: (value: boolean) => void;
  onCreated: (source: StorageSource) => Promise<void>;
  onImported: (result: Pick<OnlineImportResult, 'added' | 'skipped'>) => Promise<void>;
}) {
  const [selection, setSelection] = useState('github');
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [section, setSection] = useState<OnlineVideoSection | ''>('');
  const [error, setError] = useState<string | null>(null);
  const preset = ONLINE_PRESETS.find(({ id }) => id === selection);
  const github = selection === 'github';
  const custom = selection === 'custom';
  const links = url.split(/\r?\n/).map((address) => address.trim()).filter(Boolean);

  const submit = async () => {
    setError(null);
    setSubmitting(true);
    try {
      if (github || (custom && links.length > 1)) {
        const result = await call<Pick<OnlineImportResult, 'added' | 'skipped'>>(IPC.onlineSourcesImport, github
          ? { mode: 'github' }
          : { mode: 'links', links, name: name.trim(), section: section || undefined });
        await onImported(result);
        return;
      }
      const config: OnlineSourceConfig = preset?.config ?? { kind: 'online', url: links[0] ?? '', section: section || undefined };
      if (!config.url) throw new Error('请填写 M3U 播放列表地址');
      const source = await call<StorageSource>(IPC.sourcesCreate, {
        kind: config.kind, name: preset?.name ?? (name.trim() || '在线片源'), config,
      });
      await onCreated(source);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return <form className="surface form-surface source-form online-source" onSubmit={(event) => {
    event.preventDefault();
    if (!submitting) void submit();
  }}>
    <div className="section-heading">
      <h2>在线片源</h2>
    </div>
    <fieldset className="engine-field" disabled={submitting}>
      <legend>选择播放目录</legend>
      <div className="online-source__choices">
        <label className="online-source__choice">
          <input type="radio" name="online-source" checked={github} onChange={() => setSelection('github')} />
          <span><strong>全部 GitHub 预设片源</strong><small>{GITHUB_VOD_PRESETS.length} 个公开点播清单 · 动画、剧集和电影</small></span>
        </label>
        {ONLINE_PRESETS.map((entry) => <label key={entry.id} className="online-source__choice">
          <input type="radio" name="online-source" checked={selection === entry.id} onChange={() => setSelection(entry.id)} />
          <span><strong>{entry.name}</strong><small>{entry.description}</small></span>
        </label>)}
        <label className="online-source__choice">
          <input type="radio" name="online-source" checked={selection === 'custom'} onChange={() => setSelection('custom')} />
          <span><strong>自定义播放列表</strong><small>支持一次添加多个 GitHub 或 HTTPS M3U / HLS 地址</small></span>
        </label>
      </div>
      {github ? <GitHubPresetList /> : null}
      {custom ? <div className="online-source__custom">
        <div className="field">
          <label htmlFor="online-playlist-url">播放列表地址</label>
          <textarea id="online-playlist-url" className="input online-source__links" rows={3} value={url} required
            onChange={(event) => setUrl(event.target.value)} placeholder="每行一个地址，例如 https://github.com/…/playlist.m3u" />
        </div>
        <div className="settings-grid">
          <div className="field">
            <label htmlFor="online-playlist-name">名称</label>
            <input id="online-playlist-name" className="input" value={name} placeholder="在线片源" onChange={(event) => setName(event.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="online-playlist-section">影库分区</label>
            <select id="online-playlist-section" className="select" value={section}
              onChange={(event) => setSection(event.target.value as OnlineVideoSection | '')}>
              <option value="">自动识别</option>
              <option value="anime">动漫</option>
              <option value="tv">电视剧</option>
              <option value="movie">电影</option>
            </select>
          </div>
        </div>
      </div> : null}
    </fieldset>
    {error ? <p className="source-card__error" role="alert">{error}</p> : null}
    <div className="page-actions">
      <span className="online-source__hint">可读取的视频会加入影库。播放低清源时，会实时增强画质并在后台尝试查找高清源。</span>
      <button className="btn btn--primary" disabled={submitting}><Icon name="plus" />
        {submitting ? '正在添加…' : github ? '全部添加并扫描' : '添加并扫描'}
      </button>
    </div>
  </form>;
}

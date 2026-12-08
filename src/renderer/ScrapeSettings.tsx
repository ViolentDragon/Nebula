import { useEffect, useState } from 'react';
import { IPC } from '../shared/ipc-contract';
import { DEFAULT_AUTOMATIC_VIDEO_REPAIR, type AutomaticVideoRepair } from '../shared/video-repair';
import { call } from './ui';
import type { AppSettings } from '../shared/types';
import { TmdbSettings } from './TmdbSettings';

export function ScrapeSettings({ settings, onSave }: {
  settings: AppSettings | null;
  onSave: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toolsAvailable, setToolsAvailable] = useState(false);

  useEffect(() => {
    void call<{ available: boolean }>(IPC.videoRepairTools).then(({ available }) => setToolsAvailable(available)).catch(() => undefined);
  }, []);

  const save = async (patch: Partial<AppSettings>) => {
    setSaving(true);
    setError(null);
    try {
      await onSave(patch);
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法保存自动刮削设置');
    } finally {
      setSaving(false);
    }
  };

  return <>
    <section className="surface settings-section" aria-labelledby="scrape-settings-title">
      <header className="section-heading"><h2 id="scrape-settings-title">自动刮削</h2></header>
      <fieldset className="settings-fields" aria-label="刮削选项" disabled={!settings || saving}>
        <div className="field">
          <label className="toggle">
            <input type="checkbox" checked={settings?.autoHdScrape ?? true} aria-describedby="scrape-hd-help"
              onChange={(event) => void save({ autoHdScrape: event.currentTarget.checked })} />
            <span>自动刮削高清片源</span>
          </label>
          <small id="scrape-hd-help">在线剧集入库后自动逐集核验原生分辨率，优先检查新集。核验通过的更高清线路会存入影库，下次播放时优先使用。</small>
        </div>
        <div className="field">
          <label htmlFor="repair-target">入库与更新时生成 AI 修复视频</label>
          <select id="repair-target" className="select" value={settings?.automaticVideoRepair ?? DEFAULT_AUTOMATIC_VIDEO_REPAIR}
            disabled={!toolsAvailable} aria-describedby="repair-help"
            onChange={(event) => void save({ automaticVideoRepair: event.currentTarget.value as AutomaticVideoRepair })}>
            <option value="2k">生成 2K 文件</option>
            <option value="4k">生成 4K 文件</option>
            <option value="both">生成 2K 和 4K 文件</option>
            <option value="off">关闭</option>
          </select>
          <small id="repair-help">{toolsAvailable
            ? '4K 模式入库后优先处理正在播放的一集，没有播放时从首集开始。在线片源每 6 小时检查更新，发现新集后自动排队。'
            : '正在等待可用的 Video2X 和 FFmpeg 组件。'}</small>
        </div>
        <div className="field">
          <label className="toggle">
            <input type="checkbox" checked={settings?.anime4kEnhancement ?? true} aria-describedby="anime4k-help"
              onChange={(event) => void save({ anime4kEnhancement: event.currentTarget.checked })} />
            <span>Anime4K 动漫画质增强</span>
          </label>
          <small id="anime4k-help">内置播放器对在线动漫使用 GPU 线条修复和超分辨率。播放默认使用 1080p，可切换 2K 或 4K。GPU 滤镜不可用时会使用标准增强。
            <a className="settings-link" href="https://github.com/bloc97/Anime4K/tree/v4.0.1" target="_blank" rel="noreferrer"> Anime4K v4.0.1 · MIT</a></small>
        </div>
        <div className="field">
          <label className="toggle">
            <input type="checkbox" checked={settings?.autoMetadataScrape ?? true} aria-describedby="scrape-metadata-help"
              onChange={(event) => void save({ autoMetadataScrape: event.currentTarget.checked })} />
            <span>入库后自动补全影片资料</span>
          </label>
          <small id="scrape-metadata-help">配置下方的 TMDB 后，扫描入库时自动查询海报、简介和评分。</small>
        </div>
      </fieldset>
      {error ? <p className="error" role="alert">{error}</p> : null}
    </section>
    <TmdbSettings />
  </>;
}

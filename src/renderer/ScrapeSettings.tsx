import { useState } from 'react';
import type { AppSettings } from '../shared/types';
import { TmdbSettings } from './TmdbSettings';

type ScrapeOption = 'autoHdScrape' | 'anime4kEnhancement' | 'autoMetadataScrape';

export function ScrapeSettings({ settings, onSave }: {
  settings: AppSettings | null;
  onSave: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (option: ScrapeOption, checked: boolean) => {
    setSaving(true);
    setError(null);
    try {
      await onSave({ [option]: checked });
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
              onChange={(event) => void save('autoHdScrape', event.currentTarget.checked)} />
            <span>自动刮削高清片源</span>
          </label>
          <small id="scrape-hd-help">内置播放器先播放当前片源，同时在后台核验同一集的高清线路。核验通过后，可在「片源与刮削」中按当前进度切换。</small>
        </div>
        <div className="field">
          <label className="toggle">
            <input type="checkbox" checked={settings?.anime4kEnhancement ?? true} aria-describedby="anime4k-help"
              onChange={(event) => void save('anime4kEnhancement', event.currentTarget.checked)} />
            <span>Anime4K 动漫画质增强</span>
          </label>
          <small id="anime4k-help">内置播放器对在线动漫使用 GPU 线条修复和超分辨率。播放默认使用 1080p，可切换 2K 或 4K。GPU 滤镜不可用时会使用标准增强。
            <a className="settings-link" href="https://github.com/bloc97/Anime4K/tree/v4.0.1" target="_blank" rel="noreferrer"> Anime4K v4.0.1 · MIT</a></small>
        </div>
        <div className="field">
          <label className="toggle">
            <input type="checkbox" checked={settings?.autoMetadataScrape ?? true} aria-describedby="scrape-metadata-help"
              onChange={(event) => void save('autoMetadataScrape', event.currentTarget.checked)} />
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

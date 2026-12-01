import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { IPC } from '../shared/ipc-contract';
import type { MobileSyncStatus } from '../shared/mobile-sync';
import { call, Icon } from './ui';

export function MobileSyncSettings() {
  const [status, setStatus] = useState<MobileSyncStatus | null>(null);
  const [host, setHost] = useState('');
  const [qr, setQr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error: boolean } | null>(null);

  useEffect(() => {
    let live = true;
    void call<MobileSyncStatus>(IPC.mobileSyncStatus).then((data) => {
      if (!live) return;
      setStatus(data);
      setHost(data.url ? new URL(data.url).hostname : data.addresses[0] ?? '');
    }).catch((error: Error) => {
      if (live) setFeedback({ text: error.message, error: true });
    });
    return () => { live = false; };
  }, []);

  useEffect(() => {
    let live = true;
    setQr(null);
    if (status?.code) void QRCode.toDataURL(status.code, { width: 250, margin: 2, errorCorrectionLevel: 'M' })
      .then((data) => { if (live) setQr(data); }).catch(() => undefined);
    return () => { live = false; };
  }, [status?.code]);

  const toggle = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const data = status?.enabled
        ? await call<MobileSyncStatus>(IPC.mobileSyncStop)
        : await call<MobileSyncStatus>(IPC.mobileSyncStart, { host });
      setStatus(data);
    } catch (error) {
      setFeedback({ text: error instanceof Error ? error.message : String(error), error: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="surface settings-section" aria-labelledby="mobile-settings">
      <div className="section-heading">
        <h2 id="mobile-settings">手机同步</h2>
        <span className="drive-count">{status?.enabled ? '已开启' : '已关闭'}</span>
      </div>
      <p className="muted">让 Android 版读取这台电脑的影库，并同步两端的观看进度。请让手机与电脑连在同一局域网，观看时保持桌面版运行。</p>
      {status ? <>
        {!status.enabled ? <div className="field">
          <label htmlFor="mobile-address">电脑局域网地址</label>
          <select id="mobile-address" className="select" value={host} onChange={(event) => setHost(event.target.value)}>
            {status.addresses.length ? status.addresses.map((address) => <option key={address}>{address}</option>)
              : <option value="">当前没有局域网地址</option>}
          </select>
        </div> : null}
        <div className="page-actions page-actions--start">
          <button className={status.enabled ? 'btn btn--ghost' : 'btn btn--primary'} disabled={busy || (!status.enabled && !host)}
            onClick={() => void toggle()}><Icon name="link" /> {busy ? '正在处理…' : status.enabled ? '关闭同步并解除配对' : '开启手机同步'}</button>
        </div>
        {status.enabled && status.code ? <div className="mobile-pair">
          {qr ? <img src={qr} alt="星云影库手机配对二维码" width={180} height={180} /> : null}
          <div className="field">
            <label htmlFor="mobile-code">Android 配对码</label>
            <small>用手机扫码打开配对，或把配对码粘贴到星云影库 Android 版。</small>
            <input id="mobile-code" className="input" value={status.code} readOnly onFocus={(event) => event.target.select()} />
            <button className="btn btn--ghost" onClick={() => {
              void navigator.clipboard.writeText(status.code!).then(() => setFeedback({ text: '配对码已复制', error: false }))
                .catch(() => setFeedback({ text: '请选中配对码后复制', error: true }));
            }}>复制配对码</button>
            <small>配对码可访问你的影库，请只在自己的设备上使用。</small>
          </div>
        </div> : null}
      </> : null}
      {feedback || status?.error ? <p className={feedback && !feedback.error ? 'success' : 'error'}
        role={feedback && !feedback.error ? 'status' : 'alert'}>{feedback?.text ?? status?.error}</p> : null}
    </section>
  );
}

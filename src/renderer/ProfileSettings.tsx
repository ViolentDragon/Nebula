import { useRef, useState, type FormEvent } from 'react';
import { PROFILE_BIO_LIMIT, PROFILE_NAME_LIMIT, type UserProfile } from '../shared/user-profile';
import { Icon } from './ui';

const AVATAR_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

export function ProfileAvatar({ src, className = '' }: { src: string | null; className?: string }) {
  return <span className={'profile-avatar ' + className} aria-hidden="true">
    {src ? <img src={src} alt="" /> : <Icon name="anime" />}
  </span>;
}

async function prepareAvatar(file: File): Promise<string> {
  if (!AVATAR_TYPES.includes(file.type) || file.size > 10 * 1024 * 1024) {
    throw new Error('请选择 10 MB 以内的 JPG、PNG 或 WebP 图片');
  }
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error('无法读取这张图片');
  });
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 256;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法处理头像图片');
    const size = Math.min(bitmap.width, bitmap.height);
    ctx.fillStyle = '#172642';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, (bitmap.width - size) / 2, (bitmap.height - size) / 2, size, size,
      0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.88);
  } finally {
    bitmap.close();
  }
}

export function ProfileSettings({ profile, onSave }: {
  profile: UserProfile | null;
  onSave: (profile: UserProfile) => Promise<void>;
}) {
  const [draft, setDraft] = useState<UserProfile | null>(null);
  const [pendingImage, setPendingImage] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const locked = saving || pendingImage;

  const closeEditor = () => {
    setDraft(null);
    setError('');
    requestAnimationFrame(() => editButton.current?.focus({ preventScroll: true }));
  };

  const chooseAvatar = async (file?: File) => {
    if (!file || locked) return;
    setError('');
    setPendingImage(true);
    try {
      const avatar = await prepareAvatar(file);
      setDraft((current) => current && { ...current, avatar });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPendingImage(false);
    }
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft || locked) return;
    if (!draft.name.trim()) {
      setError('请填写昵称');
      return;
    }
    setSaving(true);
    setError('');
    try {
      await onSave(draft);
      setNotice('个人资料已保存');
      closeEditor();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return <section className="surface settings-section profile-settings" aria-labelledby="profile-settings-title">
    <header className="section-heading">
      <h2 id="profile-settings-title">个人信息</h2>
      {profile && !draft ? <button className="btn btn--ghost" ref={editButton} onClick={() => {
        setNotice('');
        setDraft({ ...profile });
      }}><Icon name="edit" /> 编辑资料</button> : null}
    </header>
    {draft ? (
      <form className="profile-editor" onSubmit={(event) => void save(event)}>
        <div className="profile-settings__identity">
          <ProfileAvatar src={draft.avatar} />
          <div className="profile-editor__avatar">
            <input type="file" accept={AVATAR_TYPES.join(',')} ref={fileInput} hidden
              onChange={(event) => {
                const input = event.currentTarget;
                void chooseAvatar(input.files?.[0]);
                input.value = '';
              }} />
            <button type="button" className="btn btn--ghost btn--sm" disabled={locked} onClick={() => fileInput.current?.click()}>
              {pendingImage ? '正在处理…' : '选择头像'}
            </button>
            {draft.avatar ? <button type="button" className="btn btn--ghost btn--sm" disabled={locked}
              onClick={() => setDraft({ ...draft, avatar: null })}>恢复默认</button> : null}
          </div>
        </div>
        <div className="field">
          <label htmlFor="profile-name">昵称</label>
          <input id="profile-name" className="input" maxLength={PROFILE_NAME_LIMIT} autoFocus
            value={draft.name} disabled={saving} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
        </div>
        <div className="field">
          <label htmlFor="profile-bio">简介</label>
          <textarea id="profile-bio" className="input" rows={3} maxLength={PROFILE_BIO_LIMIT}
            value={draft.bio} disabled={saving} onChange={(event) => setDraft({ ...draft, bio: event.target.value })} />
        </div>
        {error ? <p className="error" role="alert">{error}</p> : null}
        <div className="page-actions">
          <button type="button" className="btn btn--ghost" disabled={locked} onClick={closeEditor}>取消</button>
          <button type="submit" className="btn btn--primary" disabled={locked}>
            <Icon name="check" /> {saving ? '正在保存…' : '保存资料'}
          </button>
        </div>
      </form>
    ) : profile ? (
      <div className="profile-settings__identity">
        <ProfileAvatar src={profile.avatar} />
        <div className="profile-settings__text">
          <p className="profile-settings__name">{profile.name}</p>
          <p className="profile-settings__bio">{profile.bio || '还没有个人简介'}</p>
        </div>
      </div>
    ) : <p className="panel__lede" role="status">正在读取个人信息…</p>}
    {notice ? <p className="profile-settings__notice" role="status">{notice}</p> : null}
  </section>;
}

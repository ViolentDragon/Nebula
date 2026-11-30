import type { Repository } from './db';
import { DEFAULT_USER_PROFILE, PROFILE_BIO_LIMIT, PROFILE_NAME_LIMIT, type UserProfile } from '../shared/user-profile';

export const USER_PROFILE_KEY = 'userProfile';
const JPEG_PREFIX = 'data:image/jpeg;base64,';

function validateProfile(value: unknown): UserProfile {
  if (!value || typeof value !== 'object') throw new Error('个人资料无效');
  const { name, bio, avatar } = value as Partial<UserProfile>;
  const displayName = typeof name === 'string' ? name.trim() : '';
  if (!displayName || displayName.length > PROFILE_NAME_LIMIT) {
    throw new Error('昵称须填写 1–' + PROFILE_NAME_LIMIT + ' 个字符');
  }
  if (typeof bio !== 'string' || bio.length > PROFILE_BIO_LIMIT) {
    throw new Error('简介最多 ' + PROFILE_BIO_LIMIT + ' 个字符');
  }
  if (avatar !== null) {
    if (typeof avatar !== 'string' || avatar.length > 128_000 || !avatar.startsWith(JPEG_PREFIX)) {
      throw new Error('头像格式或大小无效');
    }
    const encoded = avatar.slice(JPEG_PREFIX.length);
    if (!/^[a-zA-Z0-9+/]+={0,2}$/.test(encoded)) throw new Error('头像格式无效');
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) {
      throw new Error('头像格式无效');
    }
  }
  return { name: displayName, bio: bio.trim(), avatar };
}

export function loadUserProfile(repo: Pick<Repository, 'getSetting'>): UserProfile {
  const stored = repo.getSetting(USER_PROFILE_KEY);
  if (!stored) return DEFAULT_USER_PROFILE;
  try {
    return validateProfile(stored);
  } catch {
    return DEFAULT_USER_PROFILE;
  }
}

export function saveUserProfile(repo: Pick<Repository, 'setSetting'>, value: unknown): UserProfile {
  const profile = validateProfile(value);
  repo.setSetting(USER_PROFILE_KEY, profile);
  return profile;
}

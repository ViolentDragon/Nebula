export interface UserProfile {
  name: string;
  bio: string;
  avatar: string | null;
}

export const DEFAULT_USER_PROFILE: UserProfile = { name: 'Nebula', bio: '', avatar: null };
export const PROFILE_NAME_LIMIT = 32;
export const PROFILE_BIO_LIMIT = 180;

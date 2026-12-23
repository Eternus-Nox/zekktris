import type { PublicUser, SelfUser } from '@zekktris/client';

/** What USER_UPDATE carries of a person, spelled as it comes. */
export interface UserUpdateWire {
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  custom_status: string | null;
  status: PublicUser['status'];
  /** These come from newer servers only. */
  bio?: string | null;
  banner_url?: string | null;
  custom_status_emoji?: string | null;
  custom_status_expires_at?: string | null;
}

/** As the rest of the app has it. What the server didn't send isn't in it, so
 *  that it isn't taken for "none". */
export function userFromUpdate(u: UserUpdateWire): PublicUser {
  return {
    id: u.id,
    username: u.username,
    displayName: u.display_name,
    avatarUrl: u.avatar_url,
    customStatus: u.custom_status,
    status: u.status,
    ...(u.banner_url !== undefined && { bannerUrl: u.banner_url }),
    ...(u.custom_status_emoji !== undefined && { customStatusEmoji: u.custom_status_emoji }),
    ...(u.custom_status_expires_at !== undefined && { customStatusExpiresAt: u.custom_status_expires_at }),
  };
}

/** Ourselves, changed on another device or in another tab: what we take over.
 *  Not the status, which others see as offline when we are invisible. */
export function ourselvesFromUpdate(u: UserUpdateWire): Partial<SelfUser> {
  return {
    username: u.username,
    displayName: u.display_name,
    avatarUrl: u.avatar_url,
    ...(u.banner_url !== undefined && { bannerUrl: u.banner_url }),
    ...(u.bio !== undefined && { bio: u.bio }),
  };
}

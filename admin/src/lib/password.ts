import { post, put } from './api';

export const MIN_PASSWORD = 12;

export async function signInWithPassword(email: string, password: string) {
  await post('/auth/login/password', { email, password });
}

export async function acceptInviteWithPassword(token: string, displayName: string, password: string) {
  await post('/auth/invite/password', { token, password, displayName: displayName || undefined });
}

export async function changePassword(currentPassword: string | undefined, newPassword: string) {
  await put('/auth/password', { currentPassword, newPassword });
}

import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { post } from './api';

export async function signIn() {
  const options = await post<Parameters<typeof startAuthentication>[0]['optionsJSON']>('/auth/login/options');
  const response = await startAuthentication({ optionsJSON: options });
  await post('/auth/login/verify', { response });
}

export async function acceptInvite(token: string, displayName: string) {
  const { options, email } = await post<{
    email: string;
    options: Parameters<typeof startRegistration>[0]['optionsJSON'];
  }>('/auth/invite/options', { token });
  const response = await startRegistration({ optionsJSON: options });
  await post('/auth/invite/verify', { token, response, displayName: displayName || undefined });
  return email;
}

export async function addPasskey(nickname: string) {
  const options =
    await post<Parameters<typeof startRegistration>[0]['optionsJSON']>('/auth/passkeys/options');
  const response = await startRegistration({ optionsJSON: options });
  await post('/auth/passkeys/verify', { response, nickname: nickname || undefined });
}

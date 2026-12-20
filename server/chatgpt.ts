import { resolve } from 'node:path';
import type { ChatGPTClient, CredentialEncryption } from '@siwc/local';
import { transformKey } from './windowsSecrets.ts';

export const protection: CredentialEncryption = {
  id: 'q-win-dpapi-v1',
  isAvailable: () => process.platform === 'win32',
  async encrypt(text) {
    return Buffer.from(await transformKey(Buffer.from(text).toString('base64'), 'protect'), 'base64');
  },
  async decrypt(bytes) {
    return Buffer.from(await transformKey(Buffer.from(bytes).toString('base64'), 'unprotect'), 'base64').toString();
  },
};

export async function createAccount(directory: string, openBrowser?: (url:string)=>void): Promise<ChatGPTClient> {
  // Load the ChatGPT SDK (and its openai/jose/lockfile deps) on first account use,
  // never during server module import or route registration.
  const { createChatGPT } = await import('@siwc/local');
  return createChatGPT({
    appId: 'q-learning-workspace', appName: 'Q Learning Workspace',
    redirectPort: 0, sendHostId: true, openBrowser,
    storageDir: resolve(directory, 'ai', 'chatgpt'), credentialEncryption: protection,
  });
}

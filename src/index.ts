import {
  PikoDBProvider as AuthStorageProvider,
  MikroAuth,
  MikroMailProvider
} from 'mikroauth';
import { MikroConf } from 'mikroconf';
import { PikoDB } from 'pikodb';

import type { CombinedConfiguration } from './interfaces';

import { MikroChat } from './MikroChat';
import { startServer } from './Server.js';

import { PikoDBProvider as ChatStorageProvider } from './providers/PikoDBProvider';

import { mikrochatOptions } from './config/mikrochatOptions';
import { addEmailTemplatesToConfig } from './config/addEmailTemplatesToConfig';

/**
 * @description This starts MikroChat by first wiring up dependencies
 * and then starting a MikroServe instance to serve MikroChat.
 */
async function start() {
  const config = getConfig() as CombinedConfiguration;
  const configWithEmailTemplates = addEmailTemplatesToConfig(config);

  const db = new PikoDB(configWithEmailTemplates.storage);
  await db.start();
  const authStorageProvider = new AuthStorageProvider(db);
  const chatStorageProvider = new ChatStorageProvider(
    db,
    configWithEmailTemplates.storage.encryptionKey || undefined,
    configWithEmailTemplates.storage.encryptionSalt || undefined
  );
  const authMode = configWithEmailTemplates.auth.authMode || 'magic-link';
  const hasEmailConfig = !!configWithEmailTemplates.email?.host;
  const emailProvider =
    authMode === 'magic-link' || hasEmailConfig
      ? new MikroMailProvider(configWithEmailTemplates.email)
      : undefined;

  const auth = new MikroAuth(
    configWithEmailTemplates,
    emailProvider as any,
    authStorageProvider
  );
  const chat = new MikroChat(
    configWithEmailTemplates.chat,
    chatStorageProvider
  );

  // Wait for the initial setup (admin user, General channel) to complete
  await chat.ready;

  await startServer({
    config: configWithEmailTemplates.server,
    auth,
    chat,
    isInviteRequired: configWithEmailTemplates.auth.isInviteRequired,
    hasEmailConfig,
    authMode,
    appUrl: configWithEmailTemplates.auth.appUrl,
    oauth: configWithEmailTemplates.oauth
  });
}

function getConfig() {
  const config = new MikroConf(mikrochatOptions).get();

  if (config.auth.debug)
    console.log('Using configuration:', redactSecrets(config as CombinedConfiguration));

  return config;
}

/**
 * @description Redact sensitive values before printing the configuration
 * to logs. Returns a deep copy with secrets replaced.
 */
function redactSecrets(config: CombinedConfiguration): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(config));

  const mask = (target: Record<string, unknown> | undefined, key: string) => {
    if (target && typeof target[key] === 'string' && target[key]) target[key] = '••••••••';
  };

  mask(clone.auth, 'jwtSecret');
  mask(clone.storage, 'encryptionKey');
  mask(clone.storage, 'encryptionSalt');
  mask(clone.email, 'password');
  mask(clone.chat?.initialUser, 'password');

  return clone;
}

start().catch((error) => {
  console.error('Failed to start MikroChat:', error);
  process.exit(1);
});

// Phase 1 only. Keep the planning server anonymous. The executor must check
// public review separately and never serialize the client or its cookie jar.
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { hasBotPolicy, type Profile } from '../profile/profile.ts';
import { createClient, type WikiClient } from './client.ts';

const credentials = z.object({
  username: z.string().trim().regex(/^[^@\r\n]+@[^@\r\n]+$/),
  password: z.string().refine((value) => value.trim().length > 0),
  operator: z.string().trim().min(1).regex(/^[^\[\]{}|<>\r\n]+$/),
});

const session = z.object({
  userinfo: z.object({ id: z.number().int().positive(), name: z.string(), rights: z.array(z.string()), anon: z.never().optional() }),
  tokens: z.object({ csrftoken: z.string().min(1) }),
});

interface Dependencies {
  read: (path: URL) => Promise<string>;
  create: typeof createClient;
}

export interface BotSession {
  readonly client: WikiClient;
  readonly account: string;
  readonly operator: string;
  readonly rights: readonly string[];
}

/** Start a dedicated session for existing-page edits. Never pass credentials through MCP. */
export async function authenticateBot(
  profile: Profile,
  dependencies: Dependencies = { read: (path) => readFile(path, 'utf8'), create: createClient },
): Promise<BotSession> {
  if (!hasBotPolicy(profile)) throw new Error('Bot approval is missing from the profile.');
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(profile.name)) throw new Error('Invalid profile name.');
  const api = new URL(profile.api);
  if (api.protocol !== 'https:' || api.username || api.password) throw new Error('Bot login requires an HTTPS API without embedded credentials.');

  const path = new URL(`../../../profiles/${profile.name}/credentials.json`, import.meta.url);
  let login: z.infer<typeof credentials>;
  try {
    login = credentials.parse(JSON.parse(await dependencies.read(path)));
  } catch {
    // JSON and schema errors may include the input.
    throw new Error('Cannot load credentials.json. Check the BotPassword username, password and operator.');
  }

  const client = dependencies.create({ api: profile.api, contact: profile.userAgentContact, maxlag: profile.rate.maxlag });
  // mwn.login stores the password in options and can log to stdout even
  // when silent. Use its cookie-aware requests without automatic retries.
  client.setOptions({ maxRetries: 0, suppressAPIWarnings: true });
  client.setRequestOptions({ maxRedirects: 0 });
  const account = login.username.slice(0, login.username.indexOf('@')).replaceAll('_', ' ');
  let verified: z.infer<typeof session>;
  try {
    const token = await client.request({ action: 'query', meta: 'tokens', type: 'login' });
    const lgtoken = z.string().min(1).parse(token.query?.tokens?.logintoken);
    const response = await client.request({ action: 'login', lgname: login.username, lgpassword: login.password, lgtoken });
    if (response.login?.result !== 'Success') throw new Error();
    const info = await client.request({ action: 'query', meta: 'userinfo|tokens', uiprop: 'rights', type: 'csrf', assert: 'user' });
    verified = session.parse(info.query);
  } catch {
    // Transport errors can include request bodies, session cookies and tokens.
    throw new Error('Could not authenticate and verify the bot session.');
  }

  const { userinfo, tokens } = verified;
  if (userinfo.name !== account || tokens.csrftoken === '+\\') throw new Error('The session does not match the expected bot account.');
  if (!userinfo.rights.includes('bot') || !userinfo.rights.includes('edit')) throw new Error('The bot session requires bot and edit rights.');
  client.csrfToken = tokens.csrftoken;
  client.loggedIn = true;
  client.setOptions({ defaultParams: { assert: 'bot', assertuser: account } });
  return { client, account, operator: login.operator, rights: userinfo.rights };
}

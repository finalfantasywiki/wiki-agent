import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadProfile } from '../../../src/shared/profile/profile.ts';
import { authenticateBot } from '../../../src/shared/wiki/auth.ts';
import { fakeWiki } from '../../helpers/fake-wiki.ts';

const profile = { ...await loadProfile('finalfantasy'), name: 'example', api: 'https://wiki.test/api.php' };
const credentials = { username: 'Example_Bot@test', password: 'fixture-only', operator: 'Editor' };
const user = { id: 2, name: 'Example Bot', rights: ['edit', 'bot'] };

function fixture(info = {}, csrf = 'fixture-token') {
  return fakeWiki((params) => {
    if (params.get('meta') === 'tokens') return { query: { tokens: { logintoken: 'fixture-login' } } };
    if (params.get('action') === 'login') return { login: { result: 'Success' } };
    return { query: { userinfo: { ...user, ...info }, tokens: { csrftoken: csrf } } };
  });
}

function dependencies(client = fixture(), raw = JSON.stringify(credentials)) {
  return {
    create: () => client,
    read: async (path: URL) => {
      assert.ok(path.pathname.endsWith('/profiles/example/credentials.json'));
      return raw;
    },
  };
}

test('checks the actual session and pins future requests to the bot', async () => {
  const client = fixture();
  client.setOptions({ defaultParams: { maxlag: 7 } });
  const result = await authenticateBot(profile, dependencies(client));
  assert.equal(result.account, user.name);
  assert.equal(result.operator, 'Editor');
  assert.deepEqual(result.rights, user.rights);
  assert.deepEqual(client.requests.map((r) => r.get('action')), ['query', 'login', 'query']);
  assert.equal(client.requests[1]?.get('lgtoken'), 'fixture-login');
  assert.equal(client.requests[1]?.get('lgpassword'), credentials.password);
  assert.equal(client.requests[2]?.get('uiprop'), 'rights');
  assert.equal(client.options.password, null);
  assert.equal(client.options.defaultParams?.maxlag, 7);
  assert.equal(client.options.defaultParams?.assertuser, user.name);
  assert.equal(client.options.defaultParams?.assert, 'bot');
  assert.equal(client.requestOptions.maxRedirects, 0);
  assert.equal(client.options.maxRetries, 0);
  assert.equal(client.csrfToken, 'fixture-token');
});

test('rejects invalid profiles before reading credentials', async () => {
  const deps = { ...dependencies(), read: async () => assert.fail('unexpected credential read') };
  await assert.rejects(authenticateBot({ ...profile, name: '../other' }, deps), /profile name/);
  await assert.rejects(authenticateBot({ ...profile, api: 'http://wiki.test' }, deps), /HTTPS/);
  await assert.rejects(authenticateBot({ ...profile, botPolicy: { url: null, note: '' } }, deps), /approval/);
});

test('malformed secrets and unsafe operators never reach the network', async () => {
  const client = fixture();
  for (const raw of ['fixture-only', ...[{ username: 'Example Bot' }, { password: '' }, { operator: 'Bad]]' }].map((o) => JSON.stringify({ ...credentials, ...o }))]) {
    await assert.rejects(authenticateBot(profile, dependencies(client, raw)), /^Error: Cannot load credentials\.json\. Check the BotPassword username, password and operator\.$/);
  }
  assert.equal(client.requests.length, 0);
});

test('failed logins and request errors disclose no response or password', async () => {
  for (const fail of [true, false]) {
    const client = fakeWiki((params) => {
      if (params.get('action') === 'query') return { query: { tokens: { logintoken: 'fixture-login' } } };
      if (fail) throw new Error(credentials.password);
      return { login: { result: 'Failed', reason: credentials.password } };
    });
    await assert.rejects(authenticateBot(profile, dependencies(client)), /^Error: Could not authenticate and verify the bot session\.$/);
    assert.equal(client.requests.length, 2);
  }
});

test('rejects mismatched, anonymous, restricted and tokenless sessions', async () => {
  for (const client of [fixture({ name: 'Someone else' }), fixture({ anon: true }), fixture({ id: 0 }), fixture({ rights: ['edit'] }), fixture({ rights: ['bot'] }), fixture({}, '+\\'), fixture({}, '')]) {
    await assert.rejects(authenticateBot(profile, dependencies(client)));
    assert.ok(!client.loggedIn);
  }
});

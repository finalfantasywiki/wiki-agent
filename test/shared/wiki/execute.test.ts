import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createPatch } from 'diff';
import { buildManifest, carryApprovals, setApproval, type ImagePlacementInput } from '../../../src/shared/plans/manifest.ts';
import { loadProfile } from '../../../src/shared/profile/profile.ts';
import { reviewText } from '../../../src/shared/profile/review.ts';
import { createPageExecutor } from '../../../src/shared/wiki/execute.ts';
import { planCleanup } from '../../../src/tasks/infobox-cleanup/plan.ts';
import { planMigration } from '../../../src/tasks/infobox-cleanup/migrate.ts';
import { SITEINFO } from '../../helpers/siteinfo.ts';
import { fakeWiki } from '../../helpers/fake-wiki.ts';

const profile = {
  ...await loadProfile('finalfantasy'), name: 'example', api: 'https://wiki.test/api.php',
  rules: { editSummary: '{summary} by {operator}', profileReview: { page: 'User:Bot', days: 2 }, forbiddenTemplates: ['forbidden'] },
};
const files = { 'profile.json': JSON.stringify(profile) };
const timestamp = '2020-01-01T00:00:00Z';
const pages = ['Hero/Gallery', 'Villain/Gallery'];

function plan(template = '{{delete|reason=Gallery replaced}}') {
  const text = template + '\nOriginal';
  const manifest = buildManifest({
    wiki: profile.name, api: profile.api,
    pageNominations: pages.map((title) => ({ title, reason: 'Gallery replaced' })),
    references: {
      edits: pages.map((title) => ({
        title, text, revid: 10, timestamp,
        diff: createPatch(title, 'Original\n', text + '\n', 'revision 10', 'planned'),
        rewrites: [{ kind: 'nominate', from: title, before: '', after: template }],
      })),
      usages: [], leftovers: [], blocked: [],
    },
  });
  return setApproval(manifest, ['p1', 'p2'], true);
}

async function setup(original = 'Original') {
  const logs = await mkdtemp(join(tmpdir(), 'wiki-executor-'));
  const state = new Map(pages.map((title) => [title, { content: original, revid: 10 }]));
  state.set('User:Bot', { content: reviewText(files), revid: 8 });
  const writes: URLSearchParams[] = [];
  const delays: number[] = [];
  const controls = { sha1: 'a'.repeat(40), fail: '', corrupt: false };
  const client = fakeWiki((params) => {
    if (params.get('meta') === 'siteinfo') return SITEINFO;
    if (params.get('action') === 'query') {
      const title = params.get('titles')!;
      if (params.has('iiprop')) return { query: { pages: title.split('|').map((name) => ({ title: name, imageinfo: [{ sha1: controls.sha1 }] })) } };
      const page = state.get(title);
      const revisions = page ? [{ revid: page.revid, timestamp, slots: { main: { content: page.content } } }] : [];
      return { query: { pages: [page ? { title, revisions } : { title, missing: true }] } };
    }
    writes.push(params);
    if (controls.fail) throw Object.assign(new Error('private transport details'), { code: controls.fail });
    const title = params.get('title')!;
    const page = state.get(title)!;
    const oldrevid = page.revid++;
    page.content = controls.corrupt ? 'Unexpected change' : params.get('text') ?? original;
    return { edit: { result: 'Success', oldrevid, newrevid: page.revid } };
  });
  client.loggedIn = true;
  client.csrfToken = 'private-token';
  client.setOptions({ maxRetries: 0 });
  const session = { client, account: 'Bot', operator: 'Editor', rights: ['bot', 'edit'] };
  const executor = createPageExecutor(session, { logs, readProfile: async () => files, wait: async (ms) => { delays.push(ms); } });
  return { executor, writes, state, controls, delays, logs, session };
}

test('a single page uses conflict protection, the operator summary and a verified revision log', async () => {
  const { executor, writes, logs } = await setup();
  const manifest = plan();
  const result = await executor.executePage(manifest, 'Hero/Gallery');
  assert.deepEqual(result.map((r) => [r.status, r.before, r.after]), [['verified', 10, 11]]);
  assert.equal(writes.length, 1);
  const request = writes[0]!;
  assert.equal(request.get('action'), 'edit');
  assert.equal(request.get('title'), 'Hero/Gallery');
  assert.equal(request.get('text'), manifest.edits[0]?.text);
  assert.equal(request.get('baserevid'), '10');
  assert.equal(request.get('nocreate'), '1');
  assert.equal(request.get('assert'), 'bot');
  assert.equal(request.get('assertuser'), 'Bot');
  assert.equal(request.get('maxlag'), String(profile.rate.maxlag));
  assert.ok(request.get('summary')?.includes(manifest.id));
  assert.match(request.get('summary')!, /by Editor$/);
  const log = await readFile(join(logs, manifest.id + '.jsonl'), 'utf8');
  assert.deepEqual(log.trim().split('\n').map((line) => JSON.parse(line).status), ['started', 'saved', 'verified']);
  assert.doesNotMatch(log, /private-token|Original/);
  await executor.executePage(manifest, 'Hero/Gallery');
  assert.equal(writes.length, 1);
});

test('batch writes are sequential, throttled, and undo runs in reverse only once', async () => {
  const { executor, writes, delays } = await setup();
  const manifest = plan();
  assert.deepEqual((await executor.executeBatch(manifest)).map((r) => r.title), pages);
  assert.equal(delays.length, 1);
  assert.ok(delays[0]! > 0 && delays[0]! <= profile.rate.editIntervalSeconds * 1000);
  assert.deepEqual((await executor.undo(manifest)).map((r) => r.title), pages.toReversed());
  for (const request of writes.slice(2)) {
    assert.equal(request.get('undo'), '11');
    assert.equal(request.get('undoafter'), '10');
    assert.equal(request.get('baserevid'), '11');
    assert.ok(!request.has('text'));
  }
  assert.deepEqual(await executor.undo(manifest), []);
  assert.equal(writes.length, 4);
});

test('skips stale and missing pages, including later human edits before undo', async () => {
  const { executor, state, writes } = await setup();
  const manifest = plan();
  state.get('Hero/Gallery')!.revid++;
  assert.deepEqual((await executor.executeBatch(manifest)).map((r) => r.status), ['skipped', 'verified']);
  state.get('Villain/Gallery')!.revid++;
  assert.equal((await executor.undo(manifest))[0]?.status, 'skipped');
  state.delete('Hero/Gallery');
  assert.equal((await executor.executePage(manifest, 'Hero/Gallery'))[0]?.status, 'skipped');
  assert.equal(writes.length, 1);
});

test('rejects mismatched targets, blocked reviews and insufficient rights', async () => {
  const { executor, session, writes, state } = await setup();
  await assert.rejects(executor.executeBatch({ ...plan(), api: 'https://other.test/api.php' }), /must match/);
  await assert.rejects(executor.executePage(plan(), 'Unknown'), /No matching/);
  // Untyped callers must not accidentally select the full batch.
  await assert.rejects(Reflect.apply(executor.executePage, executor, [plan()]), /exact title/);
  state.get('User:Bot')!.content = 'Old';
  await assert.rejects(executor.executeBatch(plan()), /outdated/);
  session.rights.pop();
  await assert.rejects(executor.executeBatch(plan()), /verified bot/);
  assert.equal(writes.length, 0);
});

test('never writes partial approvals, unrelated entries, forbidden templates or altered text', async () => {
  const { executor, writes } = await setup();
  const manifest = setApproval(plan(), ['p1'], false);
  manifest.edits[0]!.entries.push('p2');
  manifest.edits[1]!.entries = [];
  await executor.executeBatch(manifest);
  const unrelated = plan();
  unrelated.edits[0]!.entries = ['p2'];
  await executor.executePage(unrelated, 'Hero/Gallery');
  await executor.executeBatch(plan('{{forbidden}}'));
  const altered = plan();
  altered.edits[0]!.text = 'Different';
  await assert.rejects(executor.executeBatch(altered), /reviewed change/);
  assert.equal(writes.length, 0);
});

test('a conflict is reported without retry, an ambiguous failure stops the batch and blocks replay', async () => {
  const { executor, controls, writes } = await setup();
  controls.fail = 'editconflict';
  assert.equal((await executor.executePage(plan(), 'Hero/Gallery'))[0]?.status, 'conflict');
  controls.fail = 'timeout';
  const manifest = plan();
  await assert.rejects(executor.executeBatch(manifest), /^Error: Write outcome unknown/);
  await assert.rejects(executor.executeBatch(manifest), /unverified/);
  assert.equal(writes.length, 2);
});

test('a failed content check stops the batch after the first save', async () => {
  const { executor, writes, controls } = await setup();
  controls.corrupt = true;
  await assert.rejects(executor.executeBatch(plan()), /verify the saved/);
  assert.equal(writes.length, 1);
});

test('a manifest is frozen after the first write, including approval changes', async () => {
  const { executor, writes } = await setup();
  const manifest = plan();
  await executor.executePage(manifest, 'Hero/Gallery');
  await assert.rejects(executor.executeBatch(setApproval(manifest, ['p2'], false)), /Manifest changed/);
  assert.equal(writes.length, 1);
});

test('undo must restore the old content, even when the API reports success', async () => {
  const { executor, controls } = await setup();
  const manifest = plan();
  await executor.executePage(manifest, 'Hero/Gallery');
  controls.corrupt = true;
  await assert.rejects(executor.undo(manifest), /verify the saved/);
});

test('concurrent single and batch runs on a session cannot overlap', async () => {
  const { executor, writes } = await setup();
  const manifest = plan();
  const first = executor.executePage(manifest, 'Hero/Gallery');
  await assert.rejects(executor.executeBatch(manifest), /already running/);
  await first;
  assert.equal(writes.length, 1);
});

test('one approved unlink may cover several rewrites, but never runs before the placement gate', async () => {
  const { executor, writes, state } = await setup();
  const title = 'Hero';
  const original = '[[Hero/Gallery|Portraits]] and [[Hero/Gallery|Sprites]]';
  const text = 'Portraits and Sprites';
  state.set(title, { content: original, revid: 10 });
  const manifest = buildManifest({
    wiki: profile.name, api: profile.api,
    request: { task: 'gallery-cleanup', galleries: ['Hero/Gallery'] },
    pageUnlinks: [{ title: 'Hero/Gallery', reason: 'Remove incoming gallery links', usedBy: [] }],
    references: {
      edits: [{
        title, revid: 10, timestamp, text,
        diff: createPatch(title, original + '\n', text + '\n', 'revision 10', 'planned'),
        rewrites: ['Portraits', 'Sprites'].map((after) => ({ kind: 'link', from: 'Hero/Gallery', before: `[[Hero/Gallery|${after}]]`, after })),
      }],
      usages: [], leftovers: [], blocked: [],
    },
  });
  const approved = setApproval(manifest, ['u1'], true);
  assert.equal((await executor.executeBatch(approved))[0]?.status, 'skipped');
  assert.equal(writes.length, 0);
  assert.ok(approved.request?.task === 'gallery-cleanup');
  approved.request.placementsReady = true;
  assert.equal((await executor.executeBatch(approved))[0]?.status, 'verified');
  assert.equal(writes.length, 1);
});

test('legacy direct deletion entries never authorize an edit', async () => {
  const { executor, writes } = await setup();
  const manifest = plan();
  manifest.entries[0] = { kind: 'page-delete', title: 'Hero/Gallery', reason: 'Legacy', id: 'p1', approved: true, usedBy: [], warnings: [], errors: [] };
  assert.equal((await executor.executePage(manifest, 'Hero/Gallery'))[0]?.status, 'skipped');
  assert.equal(writes.length, 0);
});

const anchor = '==Gallery==\n<gallery>\nHero.png|Portrait.\n';
const placement = {
  title: 'Hero', revid: 10, timestamp, anchor, content: anchor + 'Banner.png|Banner.\n</gallery>',
  file: 'File:Hero sprites.png', sha1: 'a'.repeat(40), line: 'Hero sprites.png|Sprites.',
};

function placementPlan(...imagePlacements: typeof placement[]) {
  return buildManifest({
    wiki: profile.name, api: profile.api, imagePlacements,
    references: { edits: [], usages: [], leftovers: [], blocked: [] },
  });
}

test('placement requires approval, inserts one line and can be undone', async () => {
  const { executor, state, writes } = await setup(placement.content);
  state.set(placement.title, { content: placement.content, revid: 10 });
  const plan = placementPlan(placement);
  assert.equal((await executor.executePage(plan, placement.title))[0]?.status, 'skipped');
  assert.equal(writes.length, 0);
  const approved = setApproval(plan, ['i1'], true);
  assert.equal((await executor.executePage(approved, placement.title))[0]?.status, 'verified');
  assert.equal(writes[0]?.get('text'), anchor + 'Hero sprites.png|Sprites.\nBanner.png|Banner.\n</gallery>');
  assert.match(writes[0]!.get('summary')!, /Place images .* by Editor$/);
  assert.equal((await executor.undo(approved))[0]?.status, 'verified');
  assert.equal(state.get(placement.title)?.content, placement.content);
});

test('placement approval binds the exact image, revision, destination, anchor and caption', () => {
  const approved = setApproval(placementPlan(placement), ['i1'], true);
  for (const change of [{ title: 'Other' }, { revid: 11 }, { sha1: 'b'.repeat(40) },
    { anchor: '<gallery>\n' }, { line: 'Hero sprites.png|Art.' }, { file: 'File:X.png', line: 'X.png|Art.' }]) {
    const next = carryApprovals(approved, placementPlan({ ...placement, ...change }));
    const entry = next.entries[0];
    assert.ok(entry?.kind === 'image-placement' && !entry.approved);
  }
  assert.deepEqual(carryApprovals(approved, placementPlan(placement)).entries, approved.entries);
});

test('reject ambiguous, inactive, duplicate or unsafe gallery insertions', () => {
  for (const content of ['', anchor + placement.content, anchor, '<nowiki>\n' + placement.content + '</nowiki>',
    placement.content + '\n[[File:Hero_sprites.png]]', anchor.replace('<gallery>', '') + '</gallery>']) {
    assert.throws(() => placementPlan({ ...placement, content }));
  }
  assert.throws(() => placementPlan({ ...placement, anchor: '==Gallery==\n' }), /inside/);
  for (const line of ['Other.png|Sprites.', placement.line + '\nMore', 'Hero sprites.png|{{template}}', 'Hero sprites.png|</gallery>']) {
    assert.throws(() => placementPlan({ ...placement, line }), /plain caption/);
  }
  assert.throws(() => placementPlan(placement, placement), /Duplicate placement/);
});

test('batch skips replaced images and rejects unrelated edits even with a matching diff', async () => {
  const { executor, state, controls, writes } = await setup();
  state.set(placement.title, { content: placement.content, revid: 10 });
  const plan = setApproval(placementPlan(placement), ['i1'], true);
  controls.sha1 = 'b'.repeat(40);
  assert.equal((await executor.executeBatch(plan))[0]?.reason, 'missing or changed image');
  controls.sha1 = placement.sha1;
  const edit = plan.edits[0]!;
  edit.text += '\nOther change';
  edit.diff = createPatch(edit.title, placement.content + '\n', edit.text + '\n', 'revision 10', 'planned');
  await assert.rejects(executor.executeBatch(plan), /outside the image placement/);
  assert.equal(writes.length, 0);
});

test('separate placements share one verified write only after every approval and checksum matches', async () => {
  const content = 'Story.\nFooter.\nEnd';
  const first = { ...placement, content, layout: 'left' as const, anchor: 'Story.\n' };
  const second = { ...placement, content, file: 'File:Art.png', line: 'Art.png|Art.', layout: 'section' as const, anchor: 'Footer.\n' };
  const build = (sha1: string) => buildManifest({
    wiki: profile.name, api: profile.api, imagePlacements: [first, { ...second, sha1 }],
    references: { edits: [], usages: [], leftovers: [], blocked: [] },
  });
  const { executor, state, writes } = await setup(content);
  state.set(first.title, { content, revid: 10 });
  const plan = build(first.sha1);
  assert.equal(plan.edits.length, 1);
  assert.equal((await executor.executeBatch(setApproval(plan, ['i1'], true)))[0]?.status, 'skipped');
  const changed = setApproval(build('b'.repeat(40)), ['i1', 'i2'], true);
  assert.equal((await executor.executeBatch(changed))[0]?.reason, 'missing or changed image');
  assert.equal(writes.length, 0);
  const approved = setApproval(plan, ['i1', 'i2'], true);
  assert.equal((await executor.executeBatch(approved))[0]?.status, 'verified');
  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.get('text'), '[[File:Hero sprites.png|thumb|left|Sprites.]]\nStory.\n==Gallery==\n<gallery>\nArt.png|Art.\n</gallery>\n\nFooter.\nEnd');
  assert.equal((await executor.undo(approved))[0]?.status, 'verified');
});

test('grouped layouts preserve file order, reject conflicting anchors and guard against duplicate galleries', () => {
  const first = { ...placement, anchor: 'Story.\n', content: 'Story.\nEnd', layout: 'multiple' as const };
  const second = { ...first, file: 'File:Art.png', line: 'Art.png|Art.' };
  const build = (imagePlacements: ImagePlacementInput[]) =>
    buildManifest({ wiki: profile.name, api: profile.api, imagePlacements, references: { edits: [], usages: [], leftovers: [], blocked: [] } });
  assert.match(build([first, second]).edits[0]!.text, /\|image1=Hero sprites.png\n\|caption1=Sprites.\n\|image2=Art.png\n\|caption2=Art.\n}}\nStory/);
  assert.throws(() => build([first, { ...second, layout: 'left' }]), /Conflicting/);
  assert.throws(() => build([first, { ...second, revid: 11 }]), /base revision/);
  assert.throws(() => build([{ ...first, layout: 'section', content: '==Gallery==\nStory.\nEnd' }]), /already exists/);
  const block = build([{ ...second, layout: 'block', content: 'Story.\n[[File:More Art.png]]' }]);
  assert.ok(block.edits[0]!.text.startsWith('<gallery>\nArt.png|Art.\n</gallery>'));
  const gallery = placementPlan(placement, { ...placement, file: second.file, line: 'Art.png|Card [chi].' });
  assert.ok(gallery.edits[0]!.text.includes('Hero sprites.png|Sprites.\nArt.png|Card [chi].'));
});

const sourceBox = '{{Infobox place\n|field 1=Town field\n|items=* [[A|B]]\n|quests=Find it\n|map=Map.png\n}}\nBody';
const targetBox = '{{Infobox area\n|items=*[[A|B]]\n|quests=Find it\n}}';

async function cleanup(source = sourceBox, destination = targetBox) {
  const fixture = await setup(source);
  fixture.state.set('Town field', { revid: 9, content: destination });
  const manifest = planCleanup(fixture.session.client, profile.name, [{
    source: { title: pages[0]!, content: source, exists: true, revid: 10, timestamp },
    destination: { title: 'Town field', content: destination, exists: true, revid: 9, timestamp },
    template: 'Infobox place', destinationTemplate: 'Infobox area', linkParameter: 'field 1', parameters: ['items', 'quests'],
  }]);
  return { ...fixture, manifest, approved: setApproval(manifest, ['b1'], true) };
}

test('infobox cleanup preserves the link and other fields, requires approval and supports undo', async () => {
  const { executor, manifest, approved, state, writes } = await cleanup();
  assert.equal((await executor.executeBatch(manifest))[0]?.status, 'skipped');
  assert.equal(writes.length, 0);
  assert.equal((await executor.executeBatch(approved))[0]?.status, 'verified');
  assert.equal(state.get(pages[0]!)?.content, '{{Infobox place\n|field 1=Town field\n|map=Map.png\n}}\nBody');
  assert.equal((await executor.undo(approved))[0]?.status, 'verified');
  assert.equal(state.get(pages[0]!)?.content, sourceBox);
});

test('infobox cleanup rejects stale destinations and unrelated edits', async () => {
  const { executor, approved, state, writes } = await cleanup();
  const target = state.get('Town field')!;
  target.revid++;
  assert.equal((await executor.executeBatch(approved))[0]?.reason, 'missing or changed destination');
  target.revid--;
  approved.edits[0]!.text += 'Extra';
  await assert.rejects(executor.executeBatch(approved), /outside the approved infobox/);
  assert.equal(writes.length, 0);
});

test('cleanup refuses ambiguous, context-dependent, unlinked or different values', async () => {
  await assert.rejects(cleanup(sourceBox + sourceBox), /unique infobox/);
  await assert.rejects(cleanup(sourceBox.replace('Town field', 'Other')), /Invalid destination/);
  await assert.rejects(cleanup(sourceBox, targetBox.replace('Find it', 'Different')), /different/);
  await assert.rejects(cleanup(sourceBox.replace('Find it', '[[#Here]]'), targetBox.replace('Find it', '[[#Here]]')), /context-dependent/);
});


const town = '{{Infobox place\n|game items=Ring\n|game quests=Go\n|game2 items=Gem\n}}\nGameplay in town.';
async function migration() {
  const fixture = await setup(town);
  fixture.state.set('Field', { content: 'Ring, Go', revid: 3 });
  const manifest = planMigration(fixture.session.client, profile.name, [{
    page: { title: pages[0]!, revid: 10, timestamp, content: town, exists: true },
    spec: { template: 'Infobox place', prefix: 'game', game: 'GAME', operation: {
      kind: 'article', fields: [{ title: 'Field', revid: 3 }],
      prose: { after: 'Gameplay in town.', sentence: 'Find the ring.' },
    } },
  }]);
  return { ...fixture, manifest, approved: setApproval(manifest, ['m1'], true) };
}

test('game migration keeps other tabs, adds the link and supports undo', async () => {
  const { executor, manifest, approved, state } = await migration();
  assert.equal((await executor.executeBatch(manifest))[0]?.status, 'skipped');
  assert.equal((await executor.executeBatch(approved))[0]?.status, 'verified');
  assert.equal(state.get(pages[0]!)?.content, '{{Infobox place\n|game2 items=Gem\n|field 1=Field\n|field game 1=GAME\n}}\nGameplay in town. Find the ring.');
  assert.equal((await executor.undo(approved))[0]?.status, 'verified');
  assert.equal(state.get(pages[0]!)?.content, town);
});

test('game migration skips changed targets and rejects altered text and implicit approval transfer', async () => {
  const { executor, approved, manifest, writes, state } = await migration();
  const target = state.get('Field')!;
  target.revid++;
  assert.equal((await executor.executeBatch(approved))[0]?.status, 'skipped');
  target.revid--;
  approved.edits[0]!.text += 'extra';
  await assert.rejects(executor.executeBatch(approved), /outside the reviewed/);
  assert.equal(writes.length, 0);
  const e = manifest.entries[0]!;
  if (e.kind !== 'infobox-migration' || e.migration.operation.kind !== 'article') assert.fail();
  e.migration.operation.fields[0]!.revid++;
  const carried = carryApprovals(approved, manifest).entries[0]!;
  assert.ok(carried.kind === 'infobox-migration' && !carried.approved);
});

test('game migration restricts template and documentation changes to one release', async () => {
  const { session } = await setup();
  const title = 'Template:Infobox place';
  const section = '<section><group name="GAME"><data source="game items"/><data source="game enemies"/><data source="game quests"/></group></section>\n';
  const rest = '<section>Other game</section>\n</panel>';
  const header = '<panel name="Series">\n';
  const spec = { template: 'Infobox place', game: 'GAME', prefix: 'game' };
  const page = { title, timestamp, exists: true, revid: 8, content: header + section + rest };
  const op = { kind: 'section' as const, panel: 'Series' };
  const plan = planMigration(session.client, profile.name, [
    { page, spec: { ...spec, operation: op } },
    { page: { ...page, title: title + '/doc', content: '|game items=\n|game enemies=\n|game quests=\n**<code>game</code>\nKeep' },
      spec: { ...spec, operation: { kind: 'documentation' } } },
  ]);
  assert.deepEqual(plan.edits.map(e => e.text), [header + rest, 'Keep']);
  assert.throws(() => planMigration(session.client, profile.name, [{ page: { ...page, title: 'Other' }, spec: { ...spec, operation: op } }]), /Wrong template/);
});

test('panel cleanup keeps other series, limits insertions to Gameplay and pins links', async () => {
  const source = town + '\n== Gameplay ==\nA ring.\n== History ==\nText';
  const { executor, session, state } = await setup(source);
  state.set('Town field', { revid: 5, content: 'Town' });
  const addition = { offset: source.split('}}')[1]!.indexOf('A ring.'), text: 'Find the gem.\n' };
  const op = { kind: 'retireRows' as const, prefixes: ['game2'], additions: [addition],
    fields: [{ slot: 1, title: 'Town field', value: 'Town field', revid: 5, game: 'GAME2' }] };
  const planPanel = () => planMigration(session.client, profile.name, [{
    page: { title: pages[0]!, revid: 10, timestamp, content: source, exists: true },
    spec: { template: 'Infobox place', prefix: 'game', game: 'GAME', operation: op },
  }]);
  const m = planPanel();
  assert.match(m.edits[0]!.text, /game items=Ring/);
  assert.doesNotMatch(m.edits[0]!.text, /game2 items/);
  assert.match(m.edits[0]!.text, /Find the gem.\nA ring/);
  addition.offset = 1;
  assert.throws(planPanel, /Outside Gameplay/);
  state.get('Town field')!.revid++;
  assert.equal((await executor.executeBatch(setApproval(m, ['m1'], true)))[0]?.status, 'skipped');
});

test('panel removal requires every expected parameter and the exact panel name', async () => {
  const { session } = await setup();
  const block = '<panel name="GAME"><data source="a items"/><data source="a enemies"/><data source="a quests"/></panel>';
  const operation = { kind: 'retirePanel' as const, prefixes: ['a'], blocks: [block] };
  const planPanel = () => planMigration(session.client, profile.name, [{
    page: { title: 'Template:Infobox place', revid: 10, timestamp, content: block + 'Keep', exists: true },
    spec: { template: 'Infobox place', prefix: 'game', game: 'GAME', operation },
  }]);
  assert.equal(planPanel().edits[0]!.text, 'Keep');
  operation.prefixes.push('other');
  assert.throws(planPanel, /Unexpected panel/);
});

test('panel documentation removes only reviewed examples and matching release labels', async () => {
  const { session } = await setup();
  const usage = '<!--GAME example-->\n|game items=\n|game quests=\n';
  const list = '*Games\n**<code>game</code> Game\n';
  const operation = { kind: 'retirePanelDoc' as const, prefixes: ['game'], blocks: [usage, list] };
  const planDoc = () => planMigration(session.client, profile.name, [{
    page: { title: 'Template:Infobox place/doc', revid: 1, timestamp, content: usage + 'Keep\n' + list + 'Other', exists: true },
    spec: { template: 'Infobox place', prefix: 'game', game: 'GAME', operation },
  }]);
  assert.equal(planDoc().edits[0]!.text, 'Keep\nOther');
  operation.blocks[0] += 'Keep\n';
  assert.throws(planDoc, /Unexpected panel documentation/);
});

test('approved template and documentation edits are handed off while article edits continue', async () => {
  const { executor, writes, state } = await setup();
  const manifest = plan();
  for (const [i, title] of ['Template:Infobox place', 'template:Infobox_place/doc'].entries()) {
    const id = 'manual' + i;
    const ref = manifest.edits[0]!;
    state.set(title, { content: 'Original', revid: 10 });
    manifest.entries.push({ kind: 'page-nominate', id, title, reason: 'Example', approved: true, errors: [], warnings: [] });
    manifest.edits.push({ ...ref, title, entries: [id],
      diff: createPatch(title, 'Original\n', ref.text + '\n', 'revision 10', 'planned'),
      rewrites: ref.rewrites.map(r => ({ ...r, from: title })) });
  }
  const result = await executor.executeBatch(manifest);
  assert.deepEqual(result.map(r => r.status), ['verified', 'verified', 'skipped', 'skipped']);
  assert.ok(result.slice(2).every(r => r.reason === 'template code requires manual publication'));
  assert.deepEqual(writes.map(w => w.get('title')), pages);
});

// Phase 1 library only. Both entry points consume the same frozen manifest
// snapshot. The anonymous MCP server never receives an authenticated client.
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createPatch } from 'diff';
import { z } from 'zod';
import { ManifestSchema, type Manifest, type ManifestEntry } from '../plans/manifest.ts';
import { applyRules } from '../plans/rules.ts';
import { hasBotPolicy, parseProfile } from '../profile/profile.ts';
import { checkProfileReview, loadReviewedFiles, type ReviewedFiles } from '../profile/review.ts';
import type { BotSession } from './auth.ts';
import { isDeepStrictEqual } from 'node:util';
import { migrate } from '../../tasks/infobox-cleanup/migrate.ts';
import { removeDuplicates } from '../../tasks/infobox-cleanup/plan.ts';
import { placeImages } from '../wikitext/image-placement.ts';
import { getFileInfo, getPages } from './read.ts';

type Edit = Manifest['edits'][number];
type Action = 'edit' | 'undo';
const record = z.object({
  action: z.enum(['edit', 'undo']),
  status: z.enum(['started', 'saved', 'verified', 'conflict', 'skipped']),
  title: z.string(),
  before: z.number().int().positive(),
  after: z.number().int().positive().optional(),
  reason: z.string().optional(),
  manifest: z.uuid(),
  snapshot: z.string(),
  original: z.string().optional(),
  api: z.string(),
  account: z.string(),
  operator: z.string(),
  time: z.string(),
});
export type ExecutionRecord = z.infer<typeof record>;

interface Options {
  logs?: string;
  readProfile?: (name: string) => Promise<ReviewedFiles>;
  wait?: (milliseconds: number) => Promise<void>;
}

const LOGS = new URL('../../../logs/', import.meta.url).pathname;

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** One page can have several entries, and several rewrites may belong to one
 * unlink. Require approval in both directions before writing the full text. */
function approvedEdit(edit: Edit, byId: Map<string, ManifestEntry>, pending: Set<string>, unlinkReady: boolean): boolean {
  if (!edit.entries.length || !edit.rewrites.length) return false;
  const entries = edit.entries.map((id) => byId.get(id));
  if (entries.some(e => e?.kind === 'infobox-cleanup' || e?.kind === 'infobox-migration')) {
    const entry = entries[0];
    return entries.length === 1 && (entry?.kind === 'infobox-cleanup' || entry?.kind === 'infobox-migration') && entry.title === edit.title &&
      entry.revid === edit.revid && entry.approved && !entry.errors.length;
  }
  if (entries.some((e) => e?.kind === 'image-placement')) {
    const expected = [...byId.values()].filter((e) => e.kind === 'image-placement' && e.title === edit.title);
    return expected.length === entries.length && expected.every((entry, i) => entry === entries[i] &&
      entry.kind === 'image-placement' && entry.approved && !entry.errors.length && entry.revid === edit.revid);
  }
  const owners = new Set<string>();
  for (const rewrite of edit.rewrites) {
    const owner = entries.find((entry) => {
      if (!entry || !('title' in entry) || entry.title !== rewrite.from || !entry.approved || entry.errors.length) return false;
      switch (entry.kind) {
        case 'page-nominate':
        case 'file-nominate':
          return rewrite.kind === 'nominate' && entry.title === edit.title;
        case 'category-tag':
          return rewrite.kind === 'category' && entry.title === edit.title &&
            rewrite.after === `[[${entry.category}]]` && !pending.has(entry.category);
        case 'page-unlink':
          return unlinkReady && !entry.usedBy.length && ['link', 'embed', 'template'].includes(rewrite.kind);
        default:
          return false;
      }
    });
    if (!owner) return false;
    owners.add(owner.id);
  }
  return edit.entries.every((id) => owners.has(id));
}

/** Never let transport errors (which may contain tokens and cookies) escape. */
async function query<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch {
    throw new Error('Could not verify wiki state. Execution stopped.');
  }
}

/** Only approved, existing-page edits are supported. Creation, moves and
 * deletions require different safeguards and cannot run through this path. */
export function createPageExecutor(session: BotSession, options: Options = {}) {
  const { client, account, operator } = session;
  const logs = options.logs ?? LOGS;
  const wait = options.wait ?? sleep;
  let busy = false;
  let nextWrite = 0;

  async function run(input: Manifest, action: Action, title?: string): Promise<ExecutionRecord[]> {
    if (busy) throw new Error('This executor is already running.');
    busy = true;
    try {
      return await execute(ManifestSchema.parse(input), action, title);
    } finally {
      busy = false;
    }
  }

  async function execute(snapshot: Manifest, action: Action, title?: string): Promise<ExecutionRecord[]> {
    if (!/^[a-z0-9][a-z0-9-]*$/i.test(snapshot.wiki)) throw new Error('Invalid wiki name.');
    const files = await (options.readProfile ?? loadReviewedFiles)(snapshot.wiki);
    const profile = parseProfile(JSON.parse(files['profile.json']), snapshot.wiki);
    if (profile.name !== snapshot.wiki || profile.api !== snapshot.api || profile.api !== client.options.apiUrl || !hasBotPolicy(profile)) {
      throw new Error('Manifest, approved wiki profile and session must match.');
    }
    if (!client.loggedIn || !session.rights.includes('bot') || !session.rights.includes('edit') || !operator.trim() ||
        !account || !client.csrfToken || client.csrfToken === '%notoken%' || client.options.maxRetries !== 0) {
      throw new Error('A verified bot session with automatic retries disabled is required.');
    }
    const review = await query(checkProfileReview(client, profile, files));
    if (review && review.state !== 'ready') throw new Error(`Public review is ${review.state} on ${review.page}.`);

    if (new Set(snapshot.entries.map((e) => e.id)).size !== snapshot.entries.length ||
        new Set(snapshot.edits.map((e) => e.title)).size !== snapshot.edits.length) throw new Error('Duplicate manifest entry or page.');
    const selected = snapshot.edits.filter((edit) => title === undefined || edit.title === title);
    if (!selected.length) throw new Error('No matching existing-page edit in this manifest.');

    // Recheck forbidden templates. Creation and rename entries are excluded
    // before applying rules because this executor never acts on them.
    const allowed = snapshot.entries.filter((e) => e.kind === 'category-tag' || e.kind === 'file-nominate' ||
      e.kind === 'infobox-migration' || e.kind === 'infobox-cleanup' || e.kind === 'image-placement' || e.kind === 'page-nominate' || e.kind === 'page-unlink');
    const checked = applyRules({ ...snapshot, entries: allowed }, profile.rules, () => '');
    const byId = new Map(checked.entries.map((e) => [e.id, e]));
    const pendingCategories = new Set(snapshot.entries.filter((e) => e.kind === 'page-create').map((e) => e.title));
    const unlinkReady = snapshot.request?.task === 'gallery-cleanup' && snapshot.request.placementsReady === true &&
      !pendingCategories.size && !snapshot.entries.some((e) => e.kind === 'question');
    const fingerprint = digest(JSON.stringify(snapshot));
    const path = join(logs, snapshot.id + '.jsonl');
    await mkdir(logs, { recursive: true });
    const history = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    const previous = history.split('\n').filter(Boolean).map((line) => record.parse(JSON.parse(line)));
    if (previous.some((r) => r.api !== profile.api || r.manifest !== snapshot.id || r.account !== account)) {
      throw new Error('Execution log does not match the manifest or account.');
    }
    const attempted = previous.filter((r) => r.status !== 'skipped');
    if (attempted.some((r) => r.snapshot !== fingerprint)) throw new Error('Manifest changed after execution started. Make a new plan.');
    const latest = new Map(attempted.map((r) => [r.title, r]));
    const last = new Map(attempted.filter((r) => r.status === 'verified').map((r) => [r.title, r]));
    if ([...latest.values()].some((r) => r.status === 'started' || r.status === 'saved')) {
      throw new Error('A previous write is unverified. Reconcile the log before continuing.');
    }

    const results: ExecutionRecord[] = [];
    const log = async (edit: Edit, before: number, status: ExecutionRecord['status'], details: Pick<ExecutionRecord, 'after' | 'reason' | 'original'> = {}) => {
      const item = record.parse({
        action, status, title: edit.title, before, ...details, manifest: snapshot.id, snapshot: fingerprint,
        api: profile.api, account, operator, time: new Date().toISOString(),
      });
      await appendFile(path, JSON.stringify(item) + '\n', { mode: 0o600, flush: true });
      if (status !== 'started' && status !== 'saved') results.push(item);
    };

    const byTitle = new Map(selected.map((edit) => [edit.title, edit]));
    // Resolve localized names and aliases with MediaWiki's namespace table.
    // Template source and documentation are published by the operator.
    if (selected.some(edit => edit.title.includes(':'))) await query(client.getSiteInfo());
    const targets = action === 'edit' ? selected : previous.toReversed()
      .filter((r) => r.action === 'edit' && r.status === 'verified' && last.get(r.title) === r)
      .map((r) => byTitle.get(r.title)).filter((e): e is Edit => e !== undefined);
    for (const edit of targets) {
      const prior = last.get(edit.title);
      const before = action === 'undo' ? prior?.after : edit.revid;
      if (!before) throw new Error('Missing base revision.');
      if (edit.title.includes(':') && new client.Title(edit.title).getNamespaceId() === 10) {
        await log(edit, before, 'skipped', { reason: 'template code requires manual publication' });
        continue;
      }
      if (action === 'edit' && prior?.status === 'verified') {
        await log(edit, before, 'skipped', { reason: 'already processed' });
        continue;
      }
      if (action === 'edit' && !approvedEdit(edit, byId, pendingCategories, unlinkReady)) {
        await log(edit, before, 'skipped', { reason: 'requires matching approvals and completed prerequisites' });
        continue;
      }

      const delay = nextWrite - performance.now();
      if (delay > 0) await wait(Math.ceil(delay));
      const [page] = await query(getPages(client, [edit.title]));
      if (!page?.exists || page.title !== edit.title || page.revid !== before || page.content === undefined) {
        await log(edit, before, 'skipped', { reason: 'missing or changed revision' });
        continue;
      }
      if (action === 'edit') {
        const placements = edit.entries.map((id) => byId.get(id)).filter((e) => e?.kind === 'image-placement');
        const cleanup = byId.get(edit.entries[0]!);
        if (cleanup?.kind === 'infobox-migration') {
          const { operation } = cleanup.migration;
          if ((operation.kind === 'article' || operation.kind === 'retireRows') && operation.fields.length) {
            const fields = await query(getPages(client, operation.fields.map(f => f.title)));
            if (operation.fields.some((f, i) => fields[i]?.title !== f.title || fields[i]?.revid !== f.revid)) {
              await log(edit, before, 'skipped', { reason: 'missing or changed field article' });
              continue;
            }
          }
          const change = migrate(client, edit.title, page.content, cleanup.migration);
          if (change.text !== edit.text || !isDeepStrictEqual(change.rewrites, edit.rewrites)) {
            throw new Error('Unexpected changes outside the reviewed infobox migration.');
          }
        }
        if (cleanup?.kind === 'infobox-cleanup') {
          const [target] = await query(getPages(client, [cleanup.destination]));
          if (!target?.exists || target.title !== cleanup.destination || target.revid !== cleanup.destinationRevision || !target.content) {
            await log(edit, before, 'skipped', { reason: 'missing or changed destination' });
            continue;
          }
          const change = removeDuplicates(client, cleanup, page.content, target.content);
          if (change.text !== edit.text || !isDeepStrictEqual(change.rewrites, edit.rewrites)) {
            throw new Error('Unexpected changes outside the approved infobox cleanup.');
          }
        }
        if (placements.length) {
          const planned = placeImages(page.content, edit.title, placements);
          if (planned.text !== edit.text || !isDeepStrictEqual(planned.rewrites, edit.rewrites)) {
            throw new Error('Unexpected changes outside the image placement.');
          }
          const images = await query(getFileInfo(client, placements.map((e) => e.file)));
          if (placements.some((entry, i) => !images[i]?.exists || images[i]?.title !== entry.file || images[i]?.sha1 !== entry.sha1)) {
            await log(edit, before, 'skipped', { reason: 'missing or changed image' });
            continue;
          }
        }
        const diff = createPatch(edit.title, page.content + '\n', edit.text + '\n', `revision ${before}`, 'planned');
        if (diff !== edit.diff || !edit.text.trim() || page.content === edit.text) throw new Error('Edit does not match the reviewed change.');
      } else if (page.content !== edit.text || prior?.before !== edit.revid || !prior.original) {
        throw new Error('The saved edit no longer matches the manifest.');
      }
      const original = digest(page.content);
      const kinds = new Set(edit.entries.map((id) => byId.get(id)?.kind));
      const task = kinds.has('infobox-migration') ? 'Retire game-specific location infobox details in favor of gameplay coverage'
        : kinds.has('infobox-cleanup') ? 'Remove infobox details duplicated on the linked gameplay page'
        : kinds.has('image-placement') ? 'Place images'
        : kinds.has('page-unlink') ? 'Remove gallery links'
        : kinds.has('page-nominate') || kinds.has('file-nominate') ? 'Nominate for deletion'
        : 'Update image categories';
      const description = `${action === 'undo' ? 'Undo: ' : ''}${task} (${snapshot.id})`;
      const summary = (profile.rules?.editSummary ?? '{summary}').replace(/\{(operator|summary)\}/g, (_, key) => key === 'operator' ? operator : description);
      await log(edit, before, 'started');
      let response;
      try {
        response = await client.request({
          action: 'edit', title: edit.title, baserevid: before, nocreate: true, bot: true,
          assert: 'bot', assertuser: account, maxlag: profile.rate.maxlag, summary, token: client.csrfToken,
          ...(action === 'undo' ? { undo: before, undoafter: edit.revid } : { text: edit.text }),
        });
      } catch (error) {
        if ((error as { code?: string } | null)?.code === 'editconflict') {
          await log(edit, before, 'conflict');
          continue;
        }
        throw new Error('Write outcome unknown. Check the revision history and execution log before retrying.');
      } finally {
        nextWrite = performance.now() + profile.rate.editIntervalSeconds * 1000;
      }
      const saved = response.edit;
      if (saved?.result !== 'Success' || saved.oldrevid !== before || !Number.isSafeInteger(saved.newrevid) || saved.newrevid <= before) {
        throw new Error('Unexpected edit response. Verify the wiki revision before continuing.');
      }
      await log(edit, before, 'saved', { after: saved.newrevid });
      const [verified] = await query(getPages(client, [edit.title]));
      if (!verified || verified.revid !== saved.newrevid || verified.content === undefined ||
          (action === 'edit' ? verified.content !== edit.text : digest(verified.content) !== prior?.original)) {
        throw new Error('Could not verify the saved revision. Execution stopped.');
      }
      await log(edit, before, 'verified', { after: saved.newrevid, original });
    }
    return results;
  }

  return {
    async executePage(manifest: Manifest, title: string) {
      if (typeof title !== 'string' || !title.trim()) throw new Error('A single-page run requires an exact title.');
      return run(manifest, 'edit', title);
    },
    executeBatch: (manifest: Manifest) => run(manifest, 'edit'),
    undo: (manifest: Manifest, title?: string) => run(manifest, 'undo', title),
  };
}

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { selectSourceItems, sourceKind, sourceListing } from '../bin/douyin-source.js';

const exec = promisify(execFile);
const cli = join(import.meta.dirname, '../bin/videosays.js');
const home = mkdtempSync(join(tmpdir(), 'videosays-source-'));
const sourceId = randomUUID();
const path = '/api/v1/transcription-sources';
const items = Array.from({ length: 102 }, (_, index) => ({
  id: randomUUID(), position: index * 2, title: `recipe ${index + 1}`,
  publishedAt: null, durationSeconds: 70,
  availability: index === 101 ? 'unavailable' : 'available',
}));
let env;
let server;
let loaded = 2;
let failure;
let kind;
const submissions = [];
const reads = [];

function source() {
  return { id: sourceId, kind, title: 'Kitchen', hasMore: loaded < items.length,
    loadedCount: loaded, reportedTotal: null, items: items.slice(0, loaded) };
}

before(async () => {
  server = createServer(async (req, res) => {
    assert.equal(req.headers['x-api-key'], 'test-key');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    const route = `${req.method} ${req.url}`;
    reads.push(route);
    const send = (value, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (route === `POST ${path}/resolve`) {
      kind = body.kind;
      return send({ kind, source: source() }, 201);
    }
    if (route === `GET ${path}/${sourceId}`) return send(source());
    if (route === `POST ${path}/${sourceId}/pages`) {
      loaded = items.length;
      return send(source());
    }
    if (route === `POST ${path}/${sourceId}/batches`) {
      submissions.push({ body, key: req.headers['idempotency-key'] });
      const mode = failure;
      failure = null;
      if (mode === 'disconnect') return req.socket.destroy();
      if (mode === 'credits') return send({ error: 'Insufficient credits', code: 'insufficient_credits',
        requiredMinutes: 2, availableMinutes: 1, missingMinutes: 1 }, 402);
      const ids = mode === 'mismatch' ? [] : body.sourceItemIds;
      return send({ batchId: req.headers['idempotency-key'], status: 'pending', identity: { sourceId },
        items: ids.map(id => ({ task: { source: { sourceId, sourceItemId: id } } })) }, 202);
    }
    if (req.url.startsWith('/api/v1/batches/')) {
      const id = req.url.split('/').pop().split('?')[0];
      return send({ batchId: id, status: 'completed', items: req.url.includes('?') ? [] :
        [{ task: { result: { text: 'recipe transcript' } } }] });
    }
    send({ error: 'not found' }, 404);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  env = { ...process.env, HOME: home, VIDEOSAYS_API_URL: `http://127.0.0.1:${server.address().port}`,
    VIDEOSAYS_API_KEY: 'test-key', VIDEOSAYS_CLIENT_SURFACE: 'agent_skill' };
});

after(async () => {
  await new Promise(resolve => server.close(resolve));
  rmSync(home, { recursive: true, force: true });
});

async function run(...args) {
  const result = await exec(process.execPath, [cli, ...args], { env });
  return JSON.parse(result.stdout);
}

test('routes creator, mix, series, collection modal and ambiguous short links', () => {
  const base = 'https://www.douyin.com';
  assert.equal(sourceKind(`分享 ${base}/user/MS4creator`), 'douyin_creator');
  assert.equal(sourceKind('https://www.iesdouyin.com/share/user/12345/'), 'douyin_creator');
  for (const suffix of ['/collection/12345678901', '/mix/detail/12345678901',
    '/share/playlet/detail/12345678901/', '/user/chef?showSubTab=compilation&modal_id=12345678901']) {
    assert.equal(sourceKind(base + suffix), 'douyin_collection');
  }
  assert.equal(sourceKind('复制 https://v.douyin.com/test/ 打开', 'creator'), 'douyin_creator');
  assert.throws(() => sourceKind('https://v.douyin.com/test/'), { code: 'source_kind_required' });
  assert.throws(() => sourceKind(base + '/user/chef?modal_id=12345678901', 'creator'), { code: 'single_video_link' });
  assert.throws(() => sourceKind(base + '/user/chef', 'collection'), { code: 'source_kind_mismatch' });
  assert.throws(() => sourceKind('https://douyin.com.example.org/user/chef'), { code: 'invalid_source_url' });
});

test('preview, restore, page, select and read the completed batch', async () => {
  const preview = await run('source', 'preview', '分享 https://v.douyin.com/test/', '--kind', 'collection');
  assert.equal(preview.sourceId, sourceId);
  assert.equal(preview.kind, 'douyin_collection');
  assert.equal(preview.hasMore, true);
  assert.deepEqual(await run('source', 'show', sourceId), preview);
  await assert.rejects(run('source', 'submit', sourceId, '--select', '2-3'), /source_item_out_of_range/);
  const page = await run('source', 'more', sourceId);
  assert.deepEqual(page.items.slice(0, 2), preview.items);
  assert.equal(page.hasMore, false);
  assert.equal(submissions.length, 0);
  const key = randomUUID();
  failure = 'disconnect';
  const receipt = await run('source', 'submit', sourceId, '--select', '3,1-2', '--submission-id', key);
  assert.equal(receipt.next, `videosays batch status ${key}`);
  assert.equal(submissions.length, 2);
  assert.deepEqual(submissions[0], submissions[1]);
  assert.equal(submissions[0].key, key);
  assert.deepEqual(submissions[0].body.sourceItemIds, [items[2].id, items[0].id, items[1].id]);
  assert.equal(submissions[0].body.contentPolicyVersion, '2026-08-11');
  assert.equal(submissions[0].body.tracking.clientSurface, 'agent_skill');
  assert.deepEqual(submissions[0].body.options, { duplicatePolicy: 'reuse' });
  assert.equal((await run('batch', 'status', receipt.batchId)).items[0].task.result.text, 'recipe transcript');
  assert.deepEqual(reads.slice(-2), [`GET /api/v1/batches/${key}?view=status`, `GET /api/v1/batches/${key}`]);
  await run('source', 'submit', sourceId, '--select', '3,1-2', '--submission-id', key);
  const count = submissions.length;
  for (const extra of [['--select', '2'], ['--select', '3,1-2', '--force-new']]) {
    await assert.rejects(run('source', 'submit', sourceId, '--submission-id', key, ...extra), /idempotency_key_conflict/);
  }
  assert.equal(submissions.length, count);
});

test('rejects partial, duplicate or oversized selections and accepts a full batch', () => {
  const listing = sourceListing({ ...source(), items });
  assert.equal(selectSourceItems(listing, '1-100').length, 100);
  for (const expression of ['0', '2-1', '1,1', '1-101', '1-100,101', '1e9', '1,102', '1-9007199254740992']) {
    assert.throws(() => selectSourceItems(listing, expression));
  }
});

test('reports pre-admission credit shortfall and rejects mismatched replay receipts', async () => {
  failure = 'credits';
  await assert.rejects(run('source', 'submit', sourceId, '--select', '1'), err =>
    err.stderr.includes('insufficient_credits') && err.stderr.includes('missingMinutes: 1') && !err.stdout);
  failure = 'mismatch';
  await assert.rejects(run('source', 'submit', sourceId, '--select', '1', '--force-new'), /source_receipt_mismatch/);
  assert.deepEqual(submissions.at(-1).body.options, { duplicatePolicy: 'force_new' });
});

import { createHash, randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Version accepted by the Videosays prepared-source API and displayed by the web client.
export const CONTENT_POLICY_VERSION = '2026-08-11';

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

export function sourceKind(input, requested) {
  if (requested && !['creator', 'collection'].includes(requested)) {
    fail('invalid_source_kind', 'Use --kind creator or --kind collection.');
  }
  const matches = input.match(/https?:\/\/[^\s<>"']+/gi) ?? [];
  if (matches.length !== 1) fail('invalid_source_url', 'Provide one public Douyin link or its share text.');
  let url;
  try {
    url = new URL(matches[0].replace(/[),.;!?，。；！？》】）]+$/u, ''));
  } catch {
    fail('invalid_source_url', 'Invalid Douyin URL.');
  }
  if (!/(^|\.)(douyin|iesdouyin|amemv)\.com$/i.test(url.hostname)) {
    fail('invalid_source_url', 'Provide a public Douyin creator or collection link.');
  }
  const videoModal = ['modal_id', 'aweme_id', 'video_id'].some(key => /^\d{10,24}$/.test(url.searchParams.get(key) ?? ''));
  const collectionPage = /^\/(?:share\/)?(?:collection|mix|series|playlet)\/(?:detail\/)?\d{10,24}(?:\/|$)/i.test(url.pathname)
    || ['collection_id', 'mix_id', 'series_id', 'playlet_id'].some(key => /^\d{10,24}$/.test(url.searchParams.get(key) ?? ''))
    || (/^\/user\//i.test(url.pathname) && url.searchParams.get('showSubTab') === 'compilation' && videoModal);
  const videoPage = videoModal || /^\/(?:share\/)?(?:video|note)\//i.test(url.pathname);
  const creatorPage = /^\/(?:share\/)?user\/(?!self(?:\/|$))[^/]+/i.test(url.pathname);
  let kind = requested;
  if (collectionPage) kind = 'collection';
  else if (videoPage) fail('single_video_link', 'This link opens one video. Use videosays transcribe or copy the source link.');
  else if (creatorPage) kind = 'creator';
  if (kind && requested && requested !== kind) fail('source_kind_mismatch', `This URL identifies a Douyin ${kind}.`);
  if (!kind) fail('source_kind_required', 'For a share link, specify --kind creator or --kind collection.');
  return `douyin_${kind}`;
}

export function sourceListing(source, expectedId) {
  if (!source?.id || (expectedId && source.id !== expectedId) || !Array.isArray(source.items)) {
    fail('invalid_source_response', 'The API returned an incomplete or mismatched source.');
  }
  // The source API returns the entire loaded list in stable, append-only order.
  return {
    sourceId: source.id,
    kind: source.kind,
    status: source.status,
    title: source.title,
    authorName: source.authorName,
    canonicalUrl: source.canonicalUrl,
    loadedCount: source.items.length,
    reportedTotal: source.reportedTotal,
    hasMore: source.hasMore,
    items: source.items.map((item, index) => ({
      number: index + 1,
      sourceItemId: item.id,
      title: item.title,
      inputUrl: item.inputUrl,
      publishedAt: item.publishedAt,
      durationSeconds: item.durationSeconds,
      availability: item.availability,
      errorCode: item.errorCode,
    })),
  };
}

export function selectSourceItems(listing, selection) {
  const ids = new Set();
  for (const part of selection.split(',')) {
    const match = /^([1-9]\d*)(?:-([1-9]\d*))?$/.exec(part.trim());
    if (!match) fail('invalid_source_selection', 'Use list numbers such as --select 2,5-8.');
    const start = Number(match[1]);
    const end = Number(match[2] ?? match[1]);
    if (!Number.isSafeInteger(end) || start > end || end - start >= 100) {
      fail('invalid_source_selection', 'Select 1–100 distinct list numbers in ascending ranges.');
    }
    if (end > listing.loadedCount) {
      const next = listing.hasMore ? ` Load another page with videosays source more ${listing.sourceId}.` : '';
      fail('source_item_out_of_range', `Only ${listing.loadedCount} items are loaded.${next}`);
    }
    for (let number = start; number <= end; number++) {
      const item = listing.items[number - 1];
      if (!item.sourceItemId || item.availability !== 'available') {
        fail('source_item_unavailable', `Item ${number} is unavailable: ${item.title}`);
      }
      if (ids.has(item.sourceItemId)) fail('duplicate_source_item', `Item ${number} was selected twice.`);
      ids.add(item.sourceItemId);
      if (ids.size > 100) fail('invalid_source_selection', 'A batch can contain at most 100 selected items.');
    }
  }
  return [...ids];
}

// The server may replay a key for the same source before comparing its selection.
// Atomically bind the key locally before the first write, including across CLI processes.
export function bindSourceSubmission(key, apiUrl, sourceId, body) {
  const dir = join(homedir(), '.videosays-source-submissions');
  const hash = createHash('sha256').update(JSON.stringify([
    apiUrl, sourceId, body.sourceItemIds, body.options, body.contentPolicyVersion,
  ])).digest('hex');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const receipt = join(dir, key);
  const temporary = join(dir, randomUUID() + '.tmp');
  writeFileSync(temporary, hash, { flag: 'wx', mode: 0o600 });
  try {
    linkSync(temporary, receipt);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    if (readFileSync(receipt, 'utf8') !== hash) {
      fail('idempotency_key_conflict', 'This submission ID belongs to a different source selection or options. Use a fresh ID for new work.');
    }
  } finally {
    unlinkSync(temporary);
  }
}

import { DAY, HOUR, cached } from '../lib/cache.js';
import { PartialResultError } from '../lib/errors.js';
import { fetchJson } from '../lib/http.js';
import { labelMatches, labelSearchTerms } from '../lib/labels.js';
import { RateLimiter, mapPool } from '../lib/limiter.js';

/** Deezer allows 50 requests / 5 s per IP; stay a bit below. */
const limiter = new RateLimiter('deezer', 40, 5_000);

const SEARCH_PAGE_SIZE = 100;
const MAX_SEARCH_PAGES = 10;
const DETAIL_BATCH = 10;
/** Albums are ingested months ahead (pre-orders), so "old" only counts well before the window. */
const STALE_LOOKBACK_DAYS = 180;
const STOP_AFTER_STALE = 10;
const MAX_DETAILS = { days: 200, year: 400 } as const;
/** Empty label searches are cached briefly only, so a Deezer search outage heals quickly. */
const EMPTY_SEARCH_TTL = 10 * 60_000;
/**
 * Deezer's `label:` field search has gone dark before (every query returns `total: 0`) while
 * `/album/{id}` kept working. A large label that always has results tells "outage" from "no albums".
 */
const CANARY_LABEL = 'Nonesuch';

interface DeezerError {
  error?: { code?: number; type?: string; message?: string };
}

interface DeezerSearchPayload extends DeezerError {
  data?: Array<{ id: number }>;
  total?: number;
  next?: string;
}

export interface DeezerAlbum {
  id: number;
  title: string;
  artist: string;
  label?: string;
  releaseDate?: string;
  recordType?: string;
  trackCount?: number;
  upc?: string;
  link?: string;
  cover?: string;
  genres: string[];
}

interface DeezerAlbumPayload extends DeezerError {
  id: number;
  title?: string;
  label?: string;
  release_date?: string;
  record_type?: string;
  nb_tracks?: number;
  upc?: string;
  link?: string;
  cover_xl?: string;
  genres?: { data?: Array<{ name?: string }> };
  artist?: { name?: string };
}

function isQuotaError(body: unknown): boolean {
  return (body as DeezerError)?.error?.code === 4;
}

async function deezerJson<T extends DeezerError>(url: string): Promise<T> {
  const body = await fetchJson<T>(url, { limiter, isThrottledBody: isQuotaError });
  if (body.error && body.error.code !== 800) {
    throw new Error(`Deezer error ${body.error.code ?? ''}: ${body.error.message ?? body.error.type ?? 'unknown'}`);
  }
  return body;
}

function addDays(day: string, delta: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

async function searchAlbumPage(query: string, index: number, limit: number): Promise<DeezerSearchPayload> {
  const url = new URL('https://api.deezer.com/search/album');
  url.searchParams.set('q', query);
  url.searchParams.set('limit', String(limit));
  url.searchParams.set('index', String(index));
  return deezerJson<DeezerSearchPayload>(url.toString());
}

/** All album ids Deezer's (fuzzy) `label:"…"` search returns, newest ingest first. */
export async function searchAlbumIdsByLabel(label: string): Promise<number[]> {
  return cached(
    `deezer:label-search:${label.toLowerCase()}`,
    (ids) => (ids.length > 0 ? HOUR : EMPTY_SEARCH_TTL),
    async () => {
      const ids = new Set<number>();
      for (let page = 0; page < MAX_SEARCH_PAGES; page += 1) {
        const payload = await searchAlbumPage(`label:"${label.replace(/"/g, '')}"`, page * SEARCH_PAGE_SIZE, SEARCH_PAGE_SIZE);
        (payload.data ?? []).forEach((entry) => ids.add(entry.id));
        if (!payload.next || (payload.data ?? []).length === 0) {
          break;
        }
      }
      // Deezer ids grow with ingestion time, so newest catalog entries come first.
      return [...ids].sort((a, b) => b - a);
    }
  );
}

/** Whether Deezer's `label:` search answers at all right now (see CANARY_LABEL). */
export async function labelSearchAvailable(): Promise<boolean> {
  return cached(
    'deezer:label-search-canary',
    (ok) => (ok ? HOUR : EMPTY_SEARCH_TTL),
    async () => {
      const payload = await searchAlbumPage(`label:"${CANARY_LABEL}"`, 0, 1);
      return (payload.data ?? []).length > 0;
    }
  ).catch(() => false);
}

export async function getAlbum(id: number): Promise<DeezerAlbum | null> {
  return cached<DeezerAlbum | null>(
    `deezer:album:${id}`,
    (album) => {
      // Fresh/upcoming releases can still change (date, label), older ones are stable.
      if (!album?.releaseDate) {
        return 6 * HOUR;
      }
      const ageDays = (Date.now() - Date.parse(album.releaseDate)) / DAY;
      return ageDays < 30 ? DAY : 30 * DAY;
    },
    async () => {
      const payload = await deezerJson<DeezerAlbumPayload>(`https://api.deezer.com/album/${id}`);
      if (payload.error || !payload.id) {
        return null;
      }
      return {
        id: payload.id,
        title: payload.title?.trim() || 'Unknown Title',
        artist: payload.artist?.name?.trim() || 'Unknown Artist',
        label: payload.label?.trim() || undefined,
        releaseDate: payload.release_date || undefined,
        recordType: payload.record_type,
        trackCount: payload.nb_tracks,
        upc: payload.upc,
        link: payload.link,
        cover: payload.cover_xl,
        genres: (payload.genres?.data ?? []).map((entry) => entry.name?.trim()).filter((name): name is string => Boolean(name))
      };
    }
  );
}

/**
 * Albums of exactly `label` released within [fromDate, toDate].
 * Walks the label's albums by descending id and stops after a streak of albums
 * released long before the window, so a weekly search costs ~20–40 requests per label.
 * An empty label search is reported as a failure when Deezer's label search is down as a whole.
 */
export async function findLabelAlbums(
  label: string,
  fromDate: string,
  toDate: string,
  mode: 'days' | 'year'
): Promise<DeezerAlbum[]> {
  // "Smallville Records" also searches "Smallville": Deezer's label phrase search needs the stored name.
  const idLists = await Promise.all(labelSearchTerms(label).map((term) => searchAlbumIdsByLabel(term)));
  const ids = [...new Set(idLists.flat())].sort((a, b) => b - a);
  if (ids.length === 0 && !(await labelSearchAvailable())) {
    throw new Error("Deezer's label search returns no results at the moment, Deezer releases of this label may be missing");
  }
  const staleBefore = addDays(fromDate, -STALE_LOOKBACK_DAYS);
  const maxDetails = MAX_DETAILS[mode];
  const found: DeezerAlbum[] = [];
  const failed: number[] = [];
  let lastError: unknown;
  let staleStreak = 0;

  const lookup = (id: number): Promise<DeezerAlbum | null | undefined> =>
    getAlbum(id).catch((error: unknown) => {
      failed.push(id);
      lastError = error;
      return undefined;
    });

  for (let offset = 0; offset < Math.min(ids.length, maxDetails); offset += DETAIL_BATCH) {
    const batch = ids.slice(offset, offset + DETAIL_BATCH);
    const albums = await mapPool(batch, DETAIL_BATCH, lookup);

    for (const album of albums) {
      if (!album?.releaseDate || !labelMatches(label, album.label)) {
        continue;
      }
      if (album.releaseDate < staleBefore) {
        staleStreak += 1;
        continue;
      }
      staleStreak = 0;
      if (album.releaseDate >= fromDate && album.releaseDate <= toDate) {
        found.push(album);
      }
    }

    if (staleStreak >= STOP_AFTER_STALE) {
      break;
    }
  }

  // Lookups that still failed after fetchJson's retries get one more try once the walk is done;
  // a missing album must show up as a failure, not as "no release".
  const retry = failed.splice(0);
  for (const album of await mapPool(retry, DETAIL_BATCH, lookup)) {
    if (album?.releaseDate && labelMatches(label, album.label) && album.releaseDate >= fromDate && album.releaseDate <= toDate) {
      found.push(album);
    }
  }
  if (failed.length > 0) {
    const reason = lastError instanceof Error ? lastError.message : String(lastError);
    throw new PartialResultError(`${failed.length} album lookup(s) failed, results may be incomplete (${reason})`, found);
  }

  return found;
}

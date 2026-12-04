import { DAY, HOUR, cached } from '../lib/cache.js';
import { fetchJson } from '../lib/http.js';
import { normalizeLabelName } from '../lib/labels.js';
import { RateLimiter } from '../lib/limiter.js';

/** Discogs: 60 req/min authenticated, 25 req/min anonymous (moving window). */
const authLimiter = new RateLimiter('discogs-auth', 55, 60_000);
const anonLimiter = new RateLimiter('discogs-anon', 22, 60_000);
/** Safety cap; the listing is sorted by year (newest first) and paging stops at older years anyway. */
const MAX_LISTING_PAGES = 10;

function userAgent(): string {
  return process.env.DISCOGS_USER_AGENT ?? 'example-app/0.0.0';
}

/**
 * `Authorization` header value: a per-request token, else `DISCOGS_TOKEN`, else the app's
 * consumer key + secret (`DISCOGS_CONSUMER_KEY` / `DISCOGS_CONSUMER_SECRET`, same 60 req/min).
 */
export function resolveDiscogsAuth(requestToken?: string): string | undefined {
  const token = requestToken?.trim() || process.env.DISCOGS_TOKEN?.trim();
  if (token) {
    return `Discogs token=${token}`;
  }
  const key = process.env.DISCOGS_CONSUMER_KEY?.trim();
  const secret = process.env.DISCOGS_CONSUMER_SECRET?.trim();
  return key && secret ? `Discogs key=${key}, secret=${secret}` : undefined;
}

/** Whether the server environment has Discogs credentials (token or consumer key + secret). */
export function discogsAuthConfigured(): boolean {
  return Boolean(resolveDiscogsAuth());
}

function discogsJson<T>(url: URL, auth?: string): Promise<T> {
  return fetchJson<T>(url.toString(), {
    limiter: auth ? authLimiter : anonLimiter,
    headers: {
      'User-Agent': userAgent(),
      ...(auth ? { Authorization: auth } : {})
    }
  });
}

interface DiscogsLabelSearchPayload {
  results?: Array<{ id: number; title?: string }>;
}

interface DiscogsLabelReleasesPayload {
  pagination?: { page?: number; pages?: number };
  releases?: Array<{ id: number; year?: number; title?: string; artist?: string }>;
}

export interface DiscogsListingEntry {
  id: number;
  year?: number;
}

interface DiscogsReleasePayload {
  id: number;
  title?: string;
  released?: string;
  year?: number;
  country?: string;
  uri?: string;
  thumb?: string;
  images?: Array<{ type?: string; uri?: string; resource_url?: string }>;
  artists_sort?: string;
  artists?: Array<{ name?: string }>;
  genres?: string[];
  styles?: string[];
  formats?: Array<{ name?: string; descriptions?: string[] }>;
  tracklist?: Array<{ type_?: string; title?: string }>;
}

export interface DiscogsReleaseDetail {
  id: number;
  title: string;
  artist: string;
  released?: string;
  year?: number;
  country?: string;
  uri?: string;
  thumb?: string;
  genres: string[];
  styles: string[];
  formatDescriptions: string[];
  trackCount?: number;
}

function toLargeDiscogsImage(url?: string): string | undefined {
  if (!url) {
    return undefined;
  }
  return url.replace(/\/q:\d+\//i, '/q:90/').replace(/\/h:\d+\//i, '/h:600/').replace(/\/w:\d+\//i, '/w:600/');
}

/**
 * Discogs label id by normalized name; `null` when nothing matches. Takes the first match in
 * Discogs' relevance order instead of an exact title: small namesakes often carry the bare name
 * ("Smallville" 76730, "Erased Tapes" 722012) while the real label is "Smallville Records" (77423)
 * or "Erased Tapes Records" (88949), and Discogs ranks the real one first.
 */
export async function findDiscogsLabelIdByName(name: string, requestToken?: string): Promise<number | null> {
  const auth = resolveDiscogsAuth(requestToken);
  // v2: earlier versions preferred exact titles and cached wrong namesakes for 30 days.
  return cached(`discogs:label-id:v2:${name.toLowerCase()}`, 30 * DAY, async () => {
    const url = new URL('https://api.discogs.com/database/search');
    url.searchParams.set('type', 'label');
    url.searchParams.set('q', name);
    url.searchParams.set('per_page', '25');
    const payload = await discogsJson<DiscogsLabelSearchPayload>(url, auth);
    const target = normalizeLabelName(name);
    return (payload.results ?? []).find((entry) => normalizeLabelName(entry.title ?? '') === target)?.id ?? null;
  });
}

/**
 * Releases listed on the label page (exact label, no fuzzy name search), filtered by year.
 * The listing is requested newest year first and paging stops below the oldest wanted year, so
 * a label with thousands of releases (Nonesuch: 8,000+) costs one or two requests.
 */
export async function listLabelReleases(labelId: number, years: number[], requestToken?: string): Promise<DiscogsListingEntry[]> {
  const auth = resolveDiscogsAuth(requestToken);
  const oldestYear = Math.min(...years);
  const all = await cached(`discogs:label-releases:${labelId}:${oldestYear}`, 6 * HOUR, async () => {
    const entries: DiscogsListingEntry[] = [];
    for (let page = 1; page <= MAX_LISTING_PAGES; page += 1) {
      const url = new URL(`https://api.discogs.com/labels/${labelId}/releases`);
      url.searchParams.set('per_page', '100');
      url.searchParams.set('page', String(page));
      url.searchParams.set('sort', 'year');
      url.searchParams.set('sort_order', 'desc');
      const payload = await discogsJson<DiscogsLabelReleasesPayload>(url, auth);
      const releases = payload.releases ?? [];
      releases.forEach((entry) => entries.push({ id: entry.id, year: entry.year }));
      // Entries without a year (0) sort last, so an older year at the end of a page means "done".
      const lastYear = releases.at(-1)?.year ?? 0;
      if (page >= (payload.pagination?.pages ?? 1) || releases.length === 0 || lastYear < oldestYear) {
        break;
      }
    }
    return entries;
  });

  const seen = new Set<number>();
  return all.filter((entry) => {
    if (seen.has(entry.id) || !entry.year || !years.includes(entry.year)) {
      return false;
    }
    seen.add(entry.id);
    return true;
  });
}

/** Exact dates of recent releases can still change; older exact dates are stable. */
function detailTtl(detail: DiscogsReleaseDetail): number {
  const exact = detail.released && /^\d{4}-\d{2}-(?!00)\d{2}$/.test(detail.released) ? Date.parse(`${detail.released}T00:00:00Z`) : NaN;
  if (Number.isNaN(exact)) {
    return 14 * DAY;
  }
  return Date.now() - exact < 60 * DAY ? DAY : 180 * DAY;
}

export async function fetchDiscogsRelease(id: number, requestToken?: string): Promise<DiscogsReleaseDetail> {
  const auth = resolveDiscogsAuth(requestToken);
  return cached(
    `discogs:release:${id}`,
    detailTtl,
    async () => {
      const payload = await discogsJson<DiscogsReleasePayload>(new URL(`https://api.discogs.com/releases/${id}`), auth);

      const primary = payload.images?.find((entry) => entry.type === 'primary') ?? payload.images?.[0];
      const formatDescriptions = (payload.formats ?? [])
        .flatMap((entry) => entry.descriptions ?? [])
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
      const tracks = (payload.tracklist ?? []).filter((entry) => entry.type_ === 'track' && Boolean(entry.title?.trim()));

      return {
        id: payload.id,
        title: payload.title?.trim() || 'Unknown Title',
        artist: payload.artists_sort?.trim() || payload.artists?.[0]?.name?.trim() || 'Unknown Artist',
        released: payload.released?.trim() || undefined,
        year: payload.year,
        country: payload.country,
        uri: payload.uri,
        thumb: primary?.uri || primary?.resource_url || toLargeDiscogsImage(payload.thumb) || undefined,
        genres: payload.genres ?? [],
        styles: payload.styles ?? [],
        formatDescriptions,
        trackCount: tracks.length > 0 ? tracks.length : undefined
      };
    }
  );
}

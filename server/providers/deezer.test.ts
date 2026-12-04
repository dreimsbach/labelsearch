import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/http.js', () => ({ fetchJson: vi.fn() }));

import { clearCache } from '../lib/cache.js';
import { PartialResultError } from '../lib/errors.js';
import { fetchJson } from '../lib/http.js';
import { findLabelAlbums, type DeezerAlbum } from './deezer.js';

interface FakeAlbum {
  id: number;
  label: string;
  release_date: string;
  title?: string;
}

function serve(albums: FakeAlbum[]): void {
  vi.mocked(fetchJson).mockImplementation(async (url: string) => {
    if (url.includes('/search/album')) {
      return { data: albums.map((album) => ({ id: album.id })), total: albums.length };
    }
    const id = Number(url.split('/album/')[1]);
    const album = albums.find((entry) => entry.id === id);
    return album
      ? { id, title: album.title ?? `Album ${id}`, label: album.label, release_date: album.release_date, artist: { name: 'Artist' } }
      : { error: { code: 800, type: 'DataException' } };
  });
}

function detailCalls(): number {
  return vi.mocked(fetchJson).mock.calls.filter(([url]) => String(url).includes('/album/') && !String(url).includes('/search/')).length;
}

describe('findLabelAlbums', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearCache();
  });

  it('keeps only exact label matches inside the window', async () => {
    serve([
      { id: 900, label: 'Neon Latency Records', release_date: '2026-11-10' },
      { id: 800, label: 'Latency', release_date: '2026-11-13', title: 'Woodcarver Steiner' },
      { id: 700, label: 'Latency Records', release_date: '2026-10-01' }
    ]);

    const albums = await findLabelAlbums('Latency', '2026-11-07', '2026-11-13', 'days');
    expect(albums.map((album) => album.title)).toEqual(['Woodcarver Steiner']);
  });

  it('finds pre-order ingests behind newer, older-dated albums', async () => {
    // Fujita was ingested months ahead: several albums with higher ids were released earlier.
    serve([
      { id: 1000, label: 'Erased Tapes', release_date: '2026-11-11' },
      { id: 990, label: 'Erased Tapes', release_date: '2026-10-30' },
      { id: 980, label: 'Erased Tapes', release_date: '2026-09-03' },
      { id: 970, label: 'Erased Tapes', release_date: '2026-08-11' },
      { id: 960, label: 'Erased Tapes', release_date: '2026-11-13', title: 'Forest of Tranquility' }
    ]);

    const albums = await findLabelAlbums('Erased Tapes', '2026-11-07', '2026-11-13', 'days');
    expect(albums.map((album) => album.title)).toEqual(['Album 1000', 'Forest of Tranquility']);
  });

  it('stops after a streak of albums released long before the window', async () => {
    const old = Array.from({ length: 60 }, (_, index) => ({ id: 500 - index, label: 'Warp Records', release_date: '2019-01-01' }));
    serve([{ id: 1000, label: 'Warp Records', release_date: '2026-11-13' }, ...old]);

    const albums = await findLabelAlbums('Warp', '2026-11-07', '2026-11-13', 'days');
    expect(albums).toHaveLength(1);
    expect(detailCalls()).toBeLessThanOrEqual(20);
  });

  it('also searches the name without "Records" when Deezer stores the short name', async () => {
    // Deezer's label:"Smallville Records" returns nothing; the albums are labelled "Smallville".
    const albums: FakeAlbum[] = [
      { id: 1127033671, label: 'Smallville', release_date: '2026-11-20', title: 'Tumbling Cycles' },
      { id: 1045993262, label: 'Smallville', release_date: '2026-09-04' }
    ];
    serve(albums);
    const base = vi.mocked(fetchJson).getMockImplementation()!;
    vi.mocked(fetchJson).mockImplementation(async (url: string, ...rest) =>
      decodeURIComponent(url).includes('label:"Smallville Records"') ? { data: [], total: 0 } : base(url, ...rest)
    );

    const found = await findLabelAlbums('Smallville Records', '2026-11-17', '2026-11-23', 'days');
    expect(found.map((album) => album.title)).toEqual(['Tumbling Cycles']);
  });

  it('retries a failed album lookup once after the walk', async () => {
    serve([{ id: 1127033671, label: 'Smallville', release_date: '2026-11-20', title: 'Tumbling Cycles' }]);
    const base = vi.mocked(fetchJson).getMockImplementation()!;
    let failures = 1;
    vi.mocked(fetchJson).mockImplementation(async (url: string, ...rest) => {
      if (url.endsWith('/album/1127033671') && failures > 0) {
        failures -= 1;
        throw new Error('timeout');
      }
      return base(url, ...rest);
    });

    const found = await findLabelAlbums('Smallville', '2026-11-17', '2026-11-23', 'days');
    expect(found.map((album) => album.title)).toEqual(['Tumbling Cycles']);
  });

  it('reports album lookups that keep failing instead of dropping them silently', async () => {
    serve([
      { id: 2000, label: 'Smallville', release_date: '2026-11-20', title: 'Tumbling Cycles' },
      { id: 1000, label: 'Smallville', release_date: '2026-11-18', title: 'Other Record' }
    ]);
    const base = vi.mocked(fetchJson).getMockImplementation()!;
    vi.mocked(fetchJson).mockImplementation(async (url: string, ...rest) => {
      if (url.endsWith('/album/2000')) {
        throw new Error('timeout');
      }
      return base(url, ...rest);
    });

    const error = await findLabelAlbums('Smallville', '2026-11-17', '2026-11-23', 'days').catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(PartialResultError);
    expect((error as PartialResultError<DeezerAlbum>).message).toContain('1 album lookup(s) failed');
    expect((error as PartialResultError<DeezerAlbum>).results.map((album) => album.title)).toEqual(['Other Record']);
  });

  it('reports it instead of "no release" when Deezer\'s label search is down', async () => {
    // In Dec 2026 Deezer's label: field search returned total 0 for every label, incl. the canary.
    vi.mocked(fetchJson).mockResolvedValue({ data: [], total: 0 });
    await expect(findLabelAlbums('Smallville Records', '2026-11-28', '2026-12-04', 'days')).rejects.toThrow(
      "Deezer's label search returns no results at the moment"
    );
  });

  it('returns no albums without a warning when only this label has no search results', async () => {
    vi.mocked(fetchJson).mockImplementation(async (url: string) =>
      decodeURIComponent(url).includes('label:"Nonesuch"') ? { data: [{ id: 1 }], total: 1 } : { data: [], total: 0 }
    );
    await expect(findLabelAlbums('Unknown Label', '2026-11-28', '2026-12-04', 'days')).resolves.toEqual([]);
  });

  it('serves repeated searches from cache', async () => {
    serve([{ id: 1, label: 'Nonesuch', release_date: '2026-11-13' }]);
    await findLabelAlbums('Nonesuch', '2026-11-07', '2026-11-13', 'days');
    const calls = vi.mocked(fetchJson).mock.calls.length;
    await findLabelAlbums('Nonesuch', '2026-11-07', '2026-11-13', 'days');
    expect(vi.mocked(fetchJson).mock.calls.length).toBe(calls);
  });
});

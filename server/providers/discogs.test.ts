import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/http.js', () => ({
  fetchJson: vi.fn()
}));

import { fetchJson } from '../lib/http.js';
import { fetchDiscogsRelease, findDiscogsLabelIdByName, listLabelReleases, resolveDiscogsAuth } from './discogs.js';

describe('discogs provider', () => {
  it('counts only real track entries in tracklist', async () => {
    vi.mocked(fetchJson).mockResolvedValue({
      id: 77,
      title: 'Sample',
      artists_sort: 'Artist',
      released: '2026-01-01',
      genres: ['Electronic'],
      styles: ['Deep House'],
      formats: [
        {
          name: 'Vinyl',
          descriptions: ['12"', '33 ⅓ RPM']
        }
      ],
      tracklist: [
        { type_: 'heading', title: 'Side A' },
        { type_: 'track', title: 'A1' },
        { type_: 'track', title: '' },
        { type_: 'track', title: 'A2' }
      ]
    });

    const detail = await fetchDiscogsRelease(77);
    expect(detail.trackCount).toBe(2);
    expect(detail.formatDescriptions).toEqual(['12"', '33 ⅓ RPM']);
  });

  it('prefers large primary image and falls back to normalized thumb size', async () => {
    vi.mocked(fetchJson).mockResolvedValueOnce({
      id: 78,
      title: 'With Image',
      artists_sort: 'Artist',
      released: '2026-01-01',
      images: [{ type: 'primary', uri: 'https://i.discogs.com/example/rs:fit/g:sm/q:90/h:600/w:600/abc.jpeg' }],
      thumb: 'https://i.discogs.com/example/rs:fit/g:sm/q:40/h:150/w:150/abc.jpeg',
      formats: [],
      tracklist: []
    });

    const withImage = await fetchDiscogsRelease(78);
    expect(withImage.thumb).toBe('https://i.discogs.com/example/rs:fit/g:sm/q:90/h:600/w:600/abc.jpeg');

    vi.mocked(fetchJson).mockResolvedValueOnce({
      id: 79,
      title: 'Thumb Only',
      artists_sort: 'Artist',
      released: '2026-01-01',
      thumb: 'https://i.discogs.com/example/rs:fit/g:sm/q:40/h:150/w:150/abc.jpeg',
      formats: [],
      tracklist: []
    });

    const thumbOnly = await fetchDiscogsRelease(79);
    expect(thumbOnly.thumb).toBe('https://i.discogs.com/example/rs:fit/g:sm/q:90/h:600/w:600/abc.jpeg');
  }, 12000);

  it('takes the first normalized name match in Discogs order, not a namesake with the exact title', async () => {
    vi.mocked(fetchJson).mockReset();
    vi.mocked(fetchJson).mockResolvedValueOnce({
      results: [
        { id: 77423, title: 'Smallville Records' },
        { id: 76730, title: 'Smallville' },
        { id: 317207, title: 'Smallville Records (2)' }
      ]
    });
    await expect(findDiscogsLabelIdByName('Smallville')).resolves.toBe(77423);
  });

  it('stops paging the year-sorted label listing below the oldest wanted year', async () => {
    vi.mocked(fetchJson).mockReset();
    vi.mocked(fetchJson)
      .mockResolvedValueOnce({
        pagination: { page: 1, pages: 81 },
        releases: [
          { id: 3, year: 2026 },
          { id: 2, year: 2026 },
          { id: 1, year: 2025 }
        ]
      })
      .mockResolvedValueOnce({ pagination: { page: 2, pages: 81 }, releases: [{ id: 9, year: 2024 }] });

    const entries = await listLabelReleases(652, [2026]);
    expect(entries.map((entry) => entry.id)).toEqual([3, 2]);
    expect(fetchJson).toHaveBeenCalledTimes(1);
    const url = new URL(String(vi.mocked(fetchJson).mock.calls[0][0]));
    expect(url.searchParams.get('sort')).toBe('year');
    expect(url.searchParams.get('sort_order')).toBe('desc');
  });
});

describe('resolveDiscogsAuth', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('prefers a request token, then DISCOGS_TOKEN, then consumer key + secret', () => {
    vi.stubEnv('DISCOGS_TOKEN', '');
    vi.stubEnv('DISCOGS_CONSUMER_KEY', 'k');
    vi.stubEnv('DISCOGS_CONSUMER_SECRET', 's');
    expect(resolveDiscogsAuth()).toBe('Discogs key=k, secret=s');
    vi.stubEnv('DISCOGS_TOKEN', 'env-token');
    expect(resolveDiscogsAuth()).toBe('Discogs token=env-token');
    expect(resolveDiscogsAuth('request-token')).toBe('Discogs token=request-token');
  });

  it('needs both consumer key and secret', () => {
    vi.stubEnv('DISCOGS_TOKEN', '');
    vi.stubEnv('DISCOGS_CONSUMER_KEY', 'k');
    vi.stubEnv('DISCOGS_CONSUMER_SECRET', '');
    expect(resolveDiscogsAuth()).toBeUndefined();
  });
});

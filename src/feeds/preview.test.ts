import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearPreviews, loadPreview, postLink, type Preview } from './preview';

const preview: Preview = { blocks: [{ kind: 'para', text: 'Hello.' }], partial: false };

describe('loadPreview', () => {
  beforeEach(clearPreviews);

  it('reads a page once per visit', async () => {
    const load = vi.fn(async () => preview);
    await loadPreview('https://a.example/1', load);
    await loadPreview('https://a.example/1', load);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('forgets a failure, so opening the card again tries again', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('nope')).mockResolvedValueOnce(preview);
    await expect(loadPreview('https://a.example/2', load)).rejects.toThrow('nope');
    await expect(loadPreview('https://a.example/2', load)).resolves.toBe(preview);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('keeps only the most recent pages', async () => {
    const load = vi.fn(async () => preview);
    for (let i = 0; i < 31; i++) await loadPreview(`https://a.example/p${i}`, load);
    await loadPreview('https://a.example/p0', load);
    expect(load).toHaveBeenCalledTimes(32);
  });
});

describe('postLink', () => {
  it('moves the link onto the blog’s linkBase, as Add does', () => {
    expect(postLink({ link: 'https://old.example/a?b=1' }, { linkBase: 'https://new.example' })).toBe('https://new.example/a?b=1');
    expect(postLink({ link: 'https://old.example/a' }, undefined)).toBe('https://old.example/a');
  });
});

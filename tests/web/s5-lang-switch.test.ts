// 中文 / English within reach of someone who cannot read the page (Gino, 2026-12-04).
// pickLocale: a first visit follows the browser's languages in their own order, so a phone set to
// English with Chinese further down opens in English (before, any Chinese anywhere won).
// changeLocale: the switch on 登入, 加入群組, a friend's invite page and 我的 › 語言 saves a
// signed-in person's choice to the account, as 我的 always did; signed out, only this browser keeps it.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  token: null as string | null,
  updateMe: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('../../src/web/lib/store', () => ({
  getState: () => ({ token: h.token }),
  actions: { updateMe: h.updateMe },
}));
vi.mock('../../src/web/lib/toast', () => ({ showToast: h.toast }));
// errors.ts pulls in the API client, which reads location at load; node has none.
vi.mock('../../src/web/lib/errors', () => ({ errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)) }));

import { changeLocale } from '../../src/web/lib/changeLocale';
import { getLocale, pickLocale, setLocale } from '../../src/web/lib/i18n';

describe('pickLocale', () => {
  it('keeps the language chosen before on this browser', () => {
    expect(pickLocale('en', ['zh-TW'])).toBe('en');
    expect(pickLocale('zh-TW', ['en-US'])).toBe('zh-TW');
  });

  it('follows the first Chinese or English language in the browser order', () => {
    expect(pickLocale(null, ['en-US', 'zh-Hant-TW'])).toBe('en');
    expect(pickLocale(null, ['zh-TW', 'en-US'])).toBe('zh-TW');
    expect(pickLocale(null, ['ja-JP', 'zh-Hant', 'en'])).toBe('zh-TW');
    expect(pickLocale(null, ['fr-FR', 'en-GB', 'zh-CN'])).toBe('en');
    expect(pickLocale(null, ['ZH-hk'])).toBe('zh-TW');
  });

  it('opens in English when neither is listed, or nothing was saved that it knows', () => {
    expect(pickLocale(null, [])).toBe('en');
    expect(pickLocale(null, ['ja-JP', 'ko-KR'])).toBe('en');
    expect(pickLocale('fr', ['ja-JP'])).toBe('en');
  });
});

describe('changeLocale', () => {
  const start = getLocale();
  beforeEach(() => {
    h.token = null;
    h.updateMe.mockReset();
    h.toast.mockReset();
  });
  afterEach(() => setLocale(start));

  it('signed out: switches this browser only', async () => {
    setLocale('zh-TW');
    await changeLocale('en');
    expect(getLocale()).toBe('en');
    expect(h.updateMe).not.toHaveBeenCalled();
    expect(h.toast).not.toHaveBeenCalled();
  });

  it('signed in: saves to the account', async () => {
    h.token = 'cookie';
    h.updateMe.mockResolvedValue({});
    await changeLocale('en');
    expect(h.updateMe).toHaveBeenCalledWith({ locale: 'en' });
    expect(h.toast).not.toHaveBeenCalled();
  });

  it('signed in and the save fails: says so in the new language', async () => {
    h.token = 'cookie';
    h.updateMe.mockImplementation(async (req: { locale: 'en' | 'zh-TW' }) => {
      setLocale(req.locale); // updateMe switches the device first
      throw new Error('offline');
    });
    await changeLocale('en');
    expect(h.toast).toHaveBeenCalledTimes(1);
    expect(h.toast.mock.calls[0][0]).toMatchObject({ kind: 'error' });
    expect(String(h.toast.mock.calls[0][0].message)).toMatch(/^The language was not saved to your account: /);
  });
});

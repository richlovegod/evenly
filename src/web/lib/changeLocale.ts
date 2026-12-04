// 中文 / English, wherever a page offers it (我的 › 語言, and the switch at the top right of 登入,
// 加入群組 and a friend's invite page; Gino, 2026-12-04). A signed-in person's choice is saved to
// the account (PATCH /api/me, so every device and the emails follow it), as 我的 has always done;
// with nobody signed in, only this browser keeps it (setLocale). The welcome page is only ever
// signed out, so it calls setLocale itself.

import type { Locale } from '../../shared/types';
import { errorMessage } from './errors';
import { setLocale, t } from './i18n';
import { actions, getState } from './store';
import { showToast } from './toast';

export async function changeLocale(l: Locale): Promise<void> {
  if (!getState().token) {
    setLocale(l);
    return;
  }
  try {
    // updateMe switches this device first, then saves.
    await actions.updateMe({ locale: l });
  } catch (err) {
    // The language already changed on this device; only saving it to the account failed.
    showToast({ message: t('語言沒有存到帳號：{e}', 'The language was not saved to your account: {e}', { e: errorMessage(err) }), kind: 'error' });
  }
}

// 中文 / English on the welcome page's sky picture (top right, like the award site's login), and
// since 2026-12-04 at the top right of 登入, 加入群組, a claim link's page and a friend's invite page
// (PageLangSwitch): two small pills in one outline, the chosen language in yolk.

import type { Locale } from '../../../shared/types';
import { changeLocale } from '../../lib/changeLocale';
import { useT } from '../../lib/i18n';
import { cx } from './Receipt';
import s from './LangSwitch.module.css';

/**
 * Each language is named in itself, in both UIs, so people can always find their own. `short` is
 * what a compact switch shows on a screen 360 px wide or less (EN), where the header's title
 * needs the room.
 */
const OPTIONS: { value: Locale; label: string; short: string; lang: string }[] = [
  { value: 'zh-TW', label: '中文', short: '中文', lang: 'zh-Hant-TW' },
  { value: 'en', label: 'English', short: 'EN', lang: 'en' },
];

export function LangSwitch({
  value,
  onChange,
  ids,
  compact,
  className,
}: {
  value: Locale;
  onChange: (l: Locale) => void;
  /** Test ids of the two options. */
  ids: { zh: string; en: string };
  /** English as EN on a narrow screen (the header's actions). */
  compact?: boolean;
  className?: string;
}) {
  const { t } = useT();
  return (
    <div role="group" aria-label={t('語言', 'Language')} className={cx(s.seg, compact && s.compact, className)}>
      {OPTIONS.map(o => (
        <button
          key={o.value}
          type="button"
          lang={o.lang}
          className={s.opt}
          aria-pressed={value === o.value}
          // The name stays the full one when the screen shows the short one.
          aria-label={compact && o.short !== o.label ? o.label : undefined}
          data-testid={o.value === 'zh-TW' ? ids.zh : ids.en}
          onClick={() => {
            if (value !== o.value) onChange(o.value);
          }}
        >
          {compact && o.short !== o.label ? (
            <>
              <span className={s.long}>{o.label}</span>
              <span className={s.short} aria-hidden="true">{o.short}</span>
            </>
          ) : (
            o.label
          )}
        </button>
      ))}
    </div>
  );
}

/**
 * The same switch at the top right of a page someone may reach from a shared link before they
 * can read it (登入, 加入群組, a claim link's page, a friend's invite page; Gino, 2026-12-04), in the
 * header's actions, compact on a narrow screen. A signed-in person's choice goes to the account,
 * as on 我的 (changeLocale).
 */
export function PageLangSwitch({ ids }: { ids: { zh: string; en: string } }) {
  const { locale } = useT();
  return <LangSwitch value={locale} onChange={l => void changeLocale(l)} ids={ids} compact />;
}

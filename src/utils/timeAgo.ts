import i18n from "../i18n";

/** Relative-time formatter. Input is a unix timestamp in **milliseconds** — the
 *  shape returned by all Tauri commands since migration 009.
 *
 *  Past a week the day count stops being useful ("213d ago"), so older times
 *  step up to weeks, months and years. */
export function timeAgo(millis: number): string {
  const t = i18n.t.bind(i18n);
  const diff = Date.now() - millis;
  if (diff < 60000) return t("time.justNow");
  const minutes = Math.floor(diff / 60000);
  if (minutes < 60) return t("time.minutesAgo", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("time.hoursAgo", { count: hours });
  const days = Math.floor(hours / 24);
  if (days < 7) return t("time.daysAgo", { count: days });
  if (days < 30) return t("time.weeksAgo", { count: Math.floor(days / 7) });
  if (days < 365) return t("time.monthsAgo", { count: Math.floor(days / 30) });
  const years = Math.floor(days / 365);
  return `${years}y ago`;
}

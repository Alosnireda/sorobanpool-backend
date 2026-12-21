export type Lang = 'EN' | 'PCM';

export type TemplateName =
  | 'joined'
  | 'price_break'
  | 'deadline_soon'
  | 'pool_filled'
  | 'pool_expired'
  | 'supplier_accepted'
  | 'dispatched'
  | 'ready_for_pickup'
  | 'confirm_pickup'
  | 'settled'
  | 'dispute_update'
  | 'offer_expiry_warning'
  | 'confirm_window_ending'
  | 'offer_taken_down';

/** SMS is the primary channel: every rendered message must fit in 160 characters. */
export const SMS_MAX = 160;

const T: Record<TemplateName, Record<Lang, string>> = {
  joined: {
    EN: 'You joined {product}: {units} units, N{naira} held safely. Paid out only after delivery.',
    PCM: 'You don join {product}: {units} units, N{naira} dey safe. Dem go pay supplier after goods reach.',
  },
  price_break: {
    EN: '{product}: price dropped to N{naira}/unit! {toGo} more units for the next break. Share the link.',
    PCM: '{product}: price don drop to N{naira}/unit! {toGo} more units reach next break. Share the link.',
  },
  deadline_soon: {
    EN: '{product} closes in {hours}h. {toGo} units to reach the minimum. Invite traders now.',
    PCM: '{product} go close in {hours}h. {toGo} units remain to reach minimum. Call traders now.',
  },
  pool_filled: {
    EN: '{product} is full! Final price N{naira}/unit. Your refund of N{refund} comes after delivery.',
    PCM: '{product} don full! Final price na N{naira}/unit. Your N{refund} refund go come after delivery.',
  },
  pool_expired: {
    EN: '{product} did not reach the minimum. Your N{naira} is being refunded in full.',
    PCM: '{product} no reach minimum. We dey return your N{naira} full.',
  },
  supplier_accepted: {
    EN: 'Good news: the supplier accepted {product}. Delivery is expected within {days} days.',
    PCM: 'Good news: supplier don accept {product}. Goods go reach within {days} days.',
  },
  dispatched: {
    EN: '{product} is on the way. Expected at {hub} by {date}.',
    PCM: '{product} dey road. E go reach {hub} by {date}.',
  },
  ready_for_pickup: {
    EN: 'Your goods are ready: collect {units} units of {product} at {hub} on {date}.',
    PCM: 'Your goods ready: come collect {units} units of {product} for {hub} on {date}.',
  },
  confirm_pickup: {
    EN: 'Collected your {product}? Tap I have collected in the app so the supplier can be paid.',
    PCM: 'You don collect your {product}? Press I have collected for the app so supplier fit collect pay.',
  },
  settled: {
    EN: '{product} is complete. Refund of N{refund} is ready in the app. Thank you!',
    PCM: '{product} don finish. Your N{refund} refund don ready for the app. Thank you!',
  },
  dispute_update: {
    EN: 'Update on your report for {product}: {status}. Open the app for details.',
    PCM: 'Update on your complain for {product}: {status}. Open the app for details.',
  },
  offer_expiry_warning: {
    EN: 'Your offer {product} expires in {hours}h. Renew it in the app to keep receiving orders.',
    PCM: 'Your offer {product} go expire in {hours}h. Renew am for the app make orders still dey come.',
  },
  confirm_window_ending: {
    EN: 'Confirm {product} within {hours}h or it auto-confirms. Open the app to confirm delivery.',
    PCM: 'Confirm {product} for {hours}h or e go auto-confirm. Open the app make you confirm delivery.',
  },
  offer_taken_down: {
    EN: 'Your offer {product} was removed: {reason}. Review and edit in the app if appropriate.',
    PCM: 'Dem don remove your offer {product}: {reason}. Check am for the app if you fit edit.',
  },
};

export function render(
  name: TemplateName,
  lang: Lang,
  vars: Record<string, string | number>,
  version: number = CURRENT_TEMPLATE_VERSION,
): string {
  const table = TEMPLATE_VERSIONS[version] ?? T;
  const missing: string[] = [];
  const out = table[name][lang].replace(/\{(\w+)\}/g, (_, k: string) => {
    if (!(k in vars)) missing.push(k);
    return String(vars[k] ?? '');
  });
  if (missing.length) throw new Error(`template ${name}/${lang}@v${version} missing variables: ${missing.join(', ')}`);
  return out;
}

export const CURRENT_TEMPLATE_VERSION = 1;
export const TEMPLATE_VERSIONS: Record<number, Record<TemplateName, Record<Lang, string>>> = {
  1: T,
};
export const currentTemplateVersion = (_name?: TemplateName): number => CURRENT_TEMPLATE_VERSION;
export const templateNames = Object.keys(T) as TemplateName[];
export const templateText = (name: TemplateName, lang: Lang, version: number = CURRENT_TEMPLATE_VERSION): string =>
  (TEMPLATE_VERSIONS[version] ?? T)[name][lang];

/** What a message is about. Users may mute a category, except where a template is critical. */
export type NotificationCategory = 'money' | 'pool' | 'delivery' | 'offer' | 'dispute';

/** The preference groups a user can mute. Every registry entry must use one of these. */
export const NOTIFICATION_CATEGORIES: readonly NotificationCategory[] = ['money', 'pool', 'delivery', 'offer', 'dispute'];

export interface TemplateMeta {
  /** What the message is about. */
  category: NotificationCategory;
  /**
   * Critical messages bypass preferences: a muted category does not stop them, because they report a change to the
   * user's money or obligations, or an enforcement action. They are still deferred by quiet hours.
   */
  critical: boolean;
  /** Allowed through quiet hours (delivery-day logistics). */
  quietHoursExempt: boolean;
}

/**
 * Every template's category, criticality and quiet-hours behaviour. This is the source of truth the
 * delivery-guards documentation is checked against; see `docs/notification-delivery-guards.md`.
 */
export const TEMPLATE_REGISTRY: Record<TemplateName, TemplateMeta> = {
  joined: { category: 'money', critical: true, quietHoursExempt: false },
  price_break: { category: 'pool', critical: false, quietHoursExempt: false },
  deadline_soon: { category: 'pool', critical: false, quietHoursExempt: false },
  pool_filled: { category: 'pool', critical: true, quietHoursExempt: false },
  pool_expired: { category: 'pool', critical: true, quietHoursExempt: false },
  supplier_accepted: { category: 'delivery', critical: false, quietHoursExempt: false },
  dispatched: { category: 'delivery', critical: false, quietHoursExempt: true },
  ready_for_pickup: { category: 'delivery', critical: true, quietHoursExempt: true },
  confirm_pickup: { category: 'delivery', critical: true, quietHoursExempt: false },
  settled: { category: 'money', critical: true, quietHoursExempt: false },
  dispute_update: { category: 'dispute', critical: true, quietHoursExempt: false },
  offer_expiry_warning: { category: 'offer', critical: false, quietHoursExempt: false },
  confirm_window_ending: { category: 'delivery', critical: true, quietHoursExempt: false },
  offer_taken_down: { category: 'offer', critical: true, quietHoursExempt: false },
};

/** Templates that are allowed through quiet hours (delivery-day messages). */
export const QUIET_HOURS_EXEMPT: ReadonlySet<TemplateName> = new Set(
  templateNames.filter((n) => TEMPLATE_REGISTRY[n].quietHoursExempt),
);

/** Quiet hours are 21:00-07:00 West Africa Time (UTC+1, no DST). */
export function inQuietHours(at: Date): boolean {
  const wat = (at.getUTCHours() + 1) % 24;
  return wat >= 21 || wat < 7;
}

export function shouldSendNow(name: TemplateName, at: Date): boolean {
  return QUIET_HOURS_EXEMPT.has(name) || !inQuietHours(at);
}

/** Next 07:00 WAT at or after `at`, used to defer quiet-hour messages. */
export function nextAllowedTime(at: Date): Date {
  if (!inQuietHours(at)) return at;
  const d = new Date(at);
  const wat = (at.getUTCHours() + 1) % 24;
  if (wat >= 21) d.setUTCDate(d.getUTCDate() + 1);
  d.setUTCHours(6, 0, 0, 0); // 07:00 WAT = 06:00 UTC
  return d;
}

const GSM7_RE = /^[@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà^{}\\[~\]|€]*$/;

export interface SmsSegmentInfo {
  encoding: 'GSM-7' | 'UCS-2';
  segments: number;
  maxSingle: number;
  overLimit: boolean;
}

/** Compute SMS segment count using GSM-7 (160/153) or UCS-2 (70/67) (#284). */
export function analyzeSmsSegments(text: string, maxSegments = 1): SmsSegmentInfo {
  const encoding = GSM7_RE.test(text) ? 'GSM-7' : 'UCS-2';
  const maxSingle = encoding === 'GSM-7' ? 160 : 70;
  const multiPart = encoding === 'GSM-7' ? 153 : 67;
  const len = text.length;
  const segments = len <= maxSingle ? 1 : Math.ceil(len / multiPart);
  return { encoding, segments, maxSingle, overLimit: segments > maxSegments };
}

/** Truncate an SMS body without splitting UTF-16 surrogate pairs. */
export function truncateSmsBody(text: string, maxChars = SMS_MAX): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars <= 3) return chars.slice(0, maxChars).join('');
  return `${chars.slice(0, maxChars - 3).join('')}...`;
}

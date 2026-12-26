import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { one } from '../db';
import { bad } from '../api/router';

/** WhatsApp through Twilio: messages, Content templates (approved by Meta through Twilio), the sender's health and usage. */
const API = 'https://api.twilio.com';
const CONTENT = 'https://content.twilio.com';
const MESSAGING = 'https://messaging.twilio.com';

/* ---------- Secrets are stored encrypted ---------- */

const key = () => createHash('sha256').update(process.env.JWT_SECRET || '').digest();

export function encrypt(text: string) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
}

export function decrypt(stored: string) {
  const [iv, tag, data] = stored.split('.').map((s) => Buffer.from(s, 'base64'));
  const d = createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}

export type WaConfig = { sid: string; token: string; from: string; service: string | null; webhook_url: string | null };

/**
 * The current gym's Twilio connection. Each gym connects its own account and number on the
 * WhatsApp setup tab; there is deliberately no site-wide .env fallback, which would make
 * every gym send from the same number.
 */
export async function waConfig(): Promise<WaConfig | null> {
  const row = await one<any>('SELECT * FROM whatsapp_settings');
  if (!row?.twilio_token_enc || !row.twilio_account_sid || !row.twilio_from) return null;
  return {
    sid: row.twilio_account_sid, token: decrypt(row.twilio_token_enc), from: row.twilio_from,
    service: row.twilio_service_sid, webhook_url: row.webhook_url,
  };
}

type Creds = Pick<WaConfig, 'sid' | 'token'>;

/** One call to Twilio. A refusal is thrown with its reason, which the screens show to the owner. */
async function twilio(cfg: Creds, url: string, init: { method?: string; json?: unknown; form?: Record<string, string> } = {}) {
  const res = await fetch(url, {
    method: init.method ?? (init.json || init.form ? 'POST' : 'GET'),
    headers: {
      Authorization: `Basic ${Buffer.from(`${cfg.sid}:${cfg.token}`).toString('base64')}`,
      ...(init.json ? { 'Content-Type': 'application/json' } : {}),
    },
    body: init.json ? JSON.stringify(init.json) : init.form ? new URLSearchParams(init.form) : undefined,
    signal: AbortSignal.timeout(15_000), // a slow Twilio answer should not hang the screen
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw bad(`Twilio: ${data?.message || `error ${res.status}`}${data?.code ? ` (code ${data.code})` : ''}`);
  }
  return data;
}

/** Follows Twilio's "next page" links, never leaving Twilio (the login travels with each request). */
async function allPages(cfg: Creds, url: string, key: string) {
  const rows: any[] = [];
  let next: string | null = url;
  for (let page = 0; next && page < 20; page++) {
    const r: any = await twilio(cfg, next);
    rows.push(...(r[key] ?? []));
    next = r.meta?.next_page_url ?? null;
    if (next && new URL(next).origin !== new URL(url).origin) next = null;
  }
  return rows;
}

/* ---------- The number ---------- */

/** The WhatsApp sender for a number like +919876543210, or null when the account does not have it. */
async function findSender(cfg: Creds, from: string) {
  const senders = await allPages(cfg, `${MESSAGING}/v2/Channels/Senders?Channel=whatsapp&PageSize=50`, 'senders');
  return senders.find((s) => s.sender_id === `whatsapp:${from}`) ?? null;
}

export async function verifyConnection(cfg: Creds & { from: string; service?: string | null }) {
  // Checked first and on its own, so a wrong login is not confused with a problem with the number.
  let account: any;
  try {
    account = await twilio(cfg, `${API}/2010-04-01/Accounts/${cfg.sid}.json`);
  } catch (e: any) {
    const size = cfg.token.length;
    const hint = /^[0-9a-f]{32}$/i.test(cfg.token)
      ? 'Copy both again from Account Info on the Twilio console home page. Test credentials and API keys do not work here.'
      : `An Auth Token is 32 letters (a to f) and numbers, but what was entered ${size === 32 ? 'has other characters in it' : `has ${size} characters`}. Your browser may have filled in a saved password, so clear the box and paste the token again.`;
    throw new Error(/code 20003/.test(e.message) ? `Twilio did not accept the login. ${hint} ${e.message}` : e.message);
  }
  if (account.status && account.status !== 'active') throw new Error(`The login is right, but this Twilio account is ${account.status}. Sort that out in Twilio first.`);
  const sender = await findSender(cfg, cfg.from).catch((e: any) => { throw new Error(`The login is right, but Twilio would not list this account's WhatsApp numbers. ${e.message}`); });
  if (!sender) throw new Error(`${cfg.from} is not a WhatsApp sender in this Twilio account. Register it in Twilio under Messaging, Senders, WhatsApp senders.`);
  if (!String(sender.status).startsWith('ONLINE')) throw new Error(`${cfg.from} is not online in Twilio yet (status: ${sender.status}).`);
  if (cfg.service) await twilio(cfg, `${MESSAGING}/v1/Services/${cfg.service}`);
  return { display_phone: cfg.from, verified_name: (sender.profile?.name ?? null) as string | null, quality_rating: (sender.properties?.quality_rating ?? null) as string | null };
}

/** "10K Customers/24hr" becomes 10000. Null when there is no number in it. */
export function parseLimit(text: string | null) {
  const m = (text ?? '').match(/^\s*([\d.,]+)\s*(K)?/i);
  return m ? Math.round(Number(m[1].replace(/,/g, '')) * (m[2] ? 1000 : 1)) || null : null;
}

/** The number's quality and daily limit, and the account's remaining balance. */
export async function liveNumberStatus(cfg: WaConfig) {
  const [sender, money] = await Promise.all([
    findSender(cfg, cfg.from),
    // A Twilio subaccount spends its parent's balance and cannot read it, so a missing balance is not an error.
    twilio(cfg, `${API}/2010-04-01/Accounts/${cfg.sid}/Balance.json`).catch(() => null),
  ]);
  const tier = (sender?.properties?.messaging_limit ?? null) as string | null;
  return {
    quality_rating: (sender?.properties?.quality_rating ?? null) as string | null, tier, limit: parseLimit(tier),
    balance: money?.balance != null ? Number(money.balance) : null, currency: money?.currency ? String(money.currency).toUpperCase() : null,
  };
}

/* ---------- Costs ---------- */

/** Twilio bills its own fee per message, on top of the WhatsApp fee for each template. */
const COST_CATEGORIES: Record<string, string> = {
  marketing: 'channels-whatsapp-template-marketing', utility: 'channels-whatsapp-template-utility',
  authentication: 'channels-whatsapp-template-authentication',
  'twilio fee, sent': 'channels-messaging-outbound', 'twilio fee, received': 'channels-messaging-inbound',
};

/** What the Twilio account was charged for WhatsApp, per day and category. Twilio's days are in GMT. */
export async function fetchUsage(cfg: WaConfig, startDay: string, endDay: string) {
  const lists = await Promise.all(Object.entries(COST_CATEGORIES).map(async ([category, name]) => {
    const query = new URLSearchParams({ Category: name, StartDate: startDay, EndDate: endDay, IncludeSubaccounts: 'false', PageSize: '1000' });
    const r = await twilio(cfg, `${API}/2010-04-01/Accounts/${cfg.sid}/Usage/Records/Daily.json?${query}`);
    return (r.usage_records ?? []).map((u: any) => ({
      day: String(u.start_date), category, volume: Number(u.count ?? 0) || 0, cost: Number(u.price ?? 0) || 0, currency: u.price_unit ? String(u.price_unit).toUpperCase() : null,
    }));
  }));
  return lists.flat().filter((p) => p.volume || p.cost) as { day: string; category: string; volume: number; cost: number; currency: string | null }[];
}

/* ---------- Templates ---------- */

const VAR = /\{\{\s*(\w+)\s*\}\}/g;

const SAMPLES: Record<string, string> = {
  name: 'Rahul Sharma', plan: 'Premium Annual', package: 'Premium Annual', gym_name: 'ABC Fitness Club',
  expiry_date: '07 Sep 2026', start_date: '01 Sep 2026', days_left: '7', due_date: '15 Sep 2026', resume_date: '15 Sep 2026',
  total_fee: '₹15,000', paid_amount: '₹10,000', amount_due: '₹5,000', due_amount: '₹5,000', payment_method: 'UPI',
  contact_phone: '+91 98765 43210', contact_email: 'info@abcfitness.com',
  receipt_no: 'REC-2026-00125', previously_paid: '₹5,000', payment_received: '₹5,000', outstanding_balance: '₹5,000', payment_date: '31 Aug 2026',
  username: 'rahul.sharma', login_url: 'https://abcgym.example.com',
  bill_no: 'BILL-1025', invoice_no: 'INV-2026-1025', purchase_date: '31 Aug 2026', products: 'Whey Protein, Shaker', total_amount: '₹4,500', discount: '₹500',
  payable_amount: '₹4,000', pos_paid_amount: '₹4,000', pos_payment_method: 'UPI', remaining_amount: '₹0', outstanding_amount: '₹1,000',
  addon_package: 'Personal Training', addon_total_fee: '₹5,000', addon_paid_amount: '₹3,000', addon_payment_method: 'UPI', addon_amount_due: '₹2,000',
  addon_start_date: '01 Sep 2026', addon_expiry_date: '30 Sep 2026', addon_days_left: '5',
  employee_id: 'EMP-1025', department: 'Fitness', designation: 'Personal Trainer', joining_date: '01 Sep 2026',
  holiday_name: 'Diwali', holiday_date: '8 Nov 2026', reopen_date: '10 Nov 2026', open_time: '7 AM', close_time: '12 PM',
};

/** Twilio wants numbered blanks. Each {{name}} becomes {{1}}, {{2}} and so on, in order. */
export function toNumbered(body: string) {
  const vars: string[] = [];
  const text = body.replace(VAR, (_, v) => { vars.push(v); return `{{${vars.length}}}`; });
  return { text, vars };
}

/** The names inside a text's blanks, in order. */
export const blankNames = (text: string) => [...text.matchAll(VAR)].map((m) => m[1]);

type Wording = { body: string; header?: string | null; footer?: string | null };

/** Twilio's text templates have no separate heading or footer, so they become a bold first line and an italic last line. */
export function fullText(t: Wording) {
  const header = t.header?.replace(/[*\r\n]+/g, ' ').trim(), footer = t.footer?.replace(/[_\r\n]+/g, ' ').trim();
  return [header && `*${header}*`, t.body.trim(), footer && `_${footer}_`].filter(Boolean).join('\n\n');
}

export function validateForWhatsApp(t: Wording) {
  const body = t.body.trim();
  if (fullText(t).length > 1024) throw bad('The message, with its heading and footer, must be 1024 characters or fewer for WhatsApp');
  if (/^\{\{/.test(body)) throw bad('WhatsApp does not allow a message to start with a blank like {{name}}. Add a word before it, like "Dear".');
  if (/\}\}$/.test(body)) throw bad('WhatsApp does not allow a message to end with a blank. Add a word or full stop after it.');
  if (/\}\}\s*\{\{/.test(body)) throw bad('WhatsApp does not allow two blanks side by side. Add a word between them.');
  if (t.header && t.header.length > 60) throw bad('The heading must be 60 characters or fewer');
  if (t.header && /[{}]/.test(t.header)) throw bad('The heading cannot contain blanks');
  if (t.footer && t.footer.length > 60) throw bad('The footer must be 60 characters or fewer');
  if (t.footer && /[{}]/.test(t.footer)) throw bad('The footer cannot contain blanks');
}

export const templateSlug = (name: string, id: number) =>
  `${name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'template'}_${id}`;

/** True for a template that lives in Twilio. Ids from the earlier direct Meta connection do not count. */
export const isTwilioTemplate = (t: { wa_template_id?: string | null } | null | undefined) => !!t?.wa_template_id?.startsWith('HX');

/** Twilio says "received" and then "pending" while Meta reviews; the app shows both as waiting. */
export const approvalStatus = (status: unknown) => {
  const s = String(status ?? '').toUpperCase();
  return !s || s === 'RECEIVED' ? 'PENDING' : s;
};

/** Creates the template in Twilio and sends it to WhatsApp for approval. */
export async function submitTemplate(cfg: WaConfig, t: any, slug: string) {
  const { text, vars } = toNumbered(fullText(t));
  const content = await twilio(cfg, `${CONTENT}/v1/Content`, {
    json: {
      friendly_name: slug, language: t.language,
      variables: Object.fromEntries(vars.map((v, i) => [String(i + 1), SAMPLES[v] ?? 'Sample'])),
      types: { 'twilio/text': { body: text } },
    },
  });
  try {
    const r = await twilio(cfg, `${CONTENT}/v1/Content/${content.sid}/ApprovalRequests/whatsapp`, { json: { name: slug, category: t.category } });
    return { id: content.sid as string, status: approvalStatus(r.status), category: (r.category ?? null) as string | null };
  } catch (e) {
    await deleteSubmittedTemplate(cfg, content.sid).catch(() => {}); // do not leave a copy that was never submitted
    throw e;
  }
}

export const deleteSubmittedTemplate = (cfg: WaConfig, sid: string) =>
  twilio(cfg, `${CONTENT}/v1/Content/${sid}`, { method: 'DELETE' });

export type RemoteTemplate = {
  id: string; name: string; language: string; status: string; category: string | null; reason: string | null;
  body: string | null; header: string | null; footer: string | null; vars: string[]; importable: boolean;
};

/** One Twilio template as the app uses it, or null when it was never sent to WhatsApp. */
export function readRemote(r: any, approval: any): RemoteTemplate | null {
  const status = String(approval?.status ?? '').toLowerCase();
  if (!status || status === 'unsubmitted') return null;
  const type: any = Object.values(r.types ?? {}).find((x: any) => typeof x?.body === 'string') ?? null;
  const vars = type ? blankNames(type.body) : [];
  // Blanks in a heading, link or picture cannot be filled by the app, and would go out with their sample values.
  const elsewhere = blankNames(JSON.stringify(r.types ?? {})).some((v) => !vars.includes(v));
  return {
    id: r.sid, name: approval.name || r.friendly_name, language: r.language, status: approvalStatus(status),
    category: approval.category ? String(approval.category).toUpperCase() : null, reason: approval.rejection_reason || null,
    body: type?.body ?? null, header: type?.header_text ?? null, footer: type?.footer ?? null, vars, importable: !!type && !elsewhere,
  };
}

/** `known` are the template ids this gym already uses: their approval is asked for one by one if the list leaves it out. */
export async function listRemoteTemplates(cfg: WaConfig, known: string[] = []) {
  const rows = await allPages(cfg, `${CONTENT}/v1/ContentAndApprovals?PageSize=100`, 'contents');
  const out: RemoteTemplate[] = [];
  for (const r of rows) {
    let a = r.approval_requests ?? r.approvals;
    if (Array.isArray(a)) a = a[0];
    a = a?.whatsapp ?? a;
    if (!a?.status && known.includes(r.sid)) a = (await twilio(cfg, `${CONTENT}/v1/Content/${r.sid}/ApprovalRequests`)).whatsapp;
    const t = readRemote(r, a);
    if (t) out.push(t);
  }
  return out;
}

/* ---------- Sending ---------- */

/** WhatsApp rejects blanks containing line breaks, tabs or long runs of spaces. */
const cleanParam = (v: string) => v.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim() || '-';

/** `keys` are the template's own blank names in order, for a template made in Twilio; otherwise they are 1, 2, 3... */
export async function sendTemplate(cfg: WaConfig, m: { to: string; content_sid: string; params: string[]; keys?: string[] | null }) {
  const vars = Object.fromEntries(m.params.map((p, i) => [m.keys?.[i] ?? String(i + 1), cleanParam(p)]));
  const r = await twilio(cfg, `${API}/2010-04-01/Accounts/${cfg.sid}/Messages.json`, {
    form: {
      To: `whatsapp:+${m.to}`, From: `whatsapp:${cfg.from}`, ContentSid: m.content_sid,
      ...(m.params.length ? { ContentVariables: JSON.stringify(vars) } : {}),
      ...(cfg.service ? { MessagingServiceSid: cfg.service } : {}),
      ...(cfg.webhook_url ? { StatusCallback: cfg.webhook_url } : {}),
    },
  });
  return (r.sid ?? '') as string;
}

/** Twilio's shared test number. It works on a free trial, but only reaches phones that have joined it. */
export const SANDBOX_NUMBER = '+14155238886';

/** Sends one plain message and waits a few seconds for the outcome, since Twilio accepts a message before it knows whether it can deliver it. */
export async function sendTest(cfg: Creds, m: { from: string; to: string; text: string }) {
  const messages = `${API}/2010-04-01/Accounts/${cfg.sid}/Messages`;
  let r = await twilio(cfg, `${messages}.json`, { form: { To: `whatsapp:${m.to}`, From: `whatsapp:${m.from}`, Body: m.text } });
  for (let i = 0; i < 4 && !['delivered', 'read', 'failed', 'undelivered'].includes(r.status); i++) {
    await new Promise((done) => setTimeout(done, 1500));
    r = await twilio(cfg, `${messages}/${r.sid}.json`);
  }
  if (r.status === 'failed' || r.status === 'undelivered') {
    const code = Number(r.error_code);
    throw bad(`Twilio could not deliver it. ${code === 63015 || code === 63016 ? 'Send the join code from this phone to the Twilio number again, then retry.' : r.error_message || ''} (code ${r.error_code ?? 'unknown'})`);
  }
  return { status: r.status as string };
}

/* ---------- Webhook ---------- */

/** Twilio signs the exact address it called followed by every field, sorted by name, using the account's Auth Token. */
export function validSignature(url: string, params: URLSearchParams, header: string | null, token: string) {
  if (!header) return false;
  const data = [...new Set(params.keys())].sort().reduce((s, k) => s + [...new Set(params.getAll(k))].sort().map((v) => k + v).join(''), url);
  const expected = Buffer.from(createHmac('sha1', token).update(data, 'utf8').digest('base64'));
  const given = Buffer.from(header);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

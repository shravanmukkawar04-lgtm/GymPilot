import { z } from 'zod';
import { asTenant, insert, one, q, tx, update } from '../db';
import { bad, notFound, parse, route } from './router';
import { costHistory, NO_CREDIT, syncWhatsAppCosts } from '../services/wa-costs';
import * as s from './schemas';
import { AUTO_VARS, channelStatus, countAudience, flushQueue, processCampaign, queueAudience } from '../services/messaging';
import { runAllAutomations } from '../services/notify';
import {
  blankNames, deleteSubmittedTemplate, encrypt, isTwilioTemplate, listRemoteTemplates, liveNumberStatus, SANDBOX_NUMBER, sendTest, submitTemplate, templateSlug, validateForWhatsApp, verifyConnection, waConfig, WaConfig,
} from '../services/whatsapp';

const templateSchema = z.object({
  name: s.reqText, subject: s.text, body: s.reqText,
  category: z.enum(['UTILITY', 'MARKETING']).default('UTILITY'), language: z.enum(['en', 'en_US', 'hi', 'mr']).default('en'),
  header: s.text, footer: s.text,
});
const AUDIENCES = ['all', 'active', 'expiring', 'expired', 'dues', 'inactive', 'birthdays', 'leads'];

route('GET', '/comms/overview', 'comms', async () => {
  // A savepoint, so a failure here cannot spoil the rest of the request.
  await tx(() => runAllAutomations()).catch((e) => console.error('[automations]', e));
  const [queue, templates, counts, channels, settings] = await Promise.all([
    q(`SELECT * FROM messages WHERE status IN ('queued','failed') ORDER BY id DESC LIMIT 200`),
    q(`SELECT * FROM message_templates ORDER BY id`),
    Promise.all(AUDIENCES.map(async (a) => [a, await countAudience(a)] as const)),
    channelStatus(),
    one<any>('SELECT auto_template_ids FROM settings'),
  ]);
  return { queue, templates, audiences: Object.fromEntries(counts), channels, auto_vars: AUTO_VARS, auto_template_ids: settings?.auto_template_ids ?? {} };
});

/** Every template, for choosing which one each automatic message sends in Settings. Unlike the overview, this starts nothing. */
route('GET', '/comms/templates', 'comms', async () => q(`SELECT id, key, name, header, body, footer, category, wa_category, wa_status, wa_template_name FROM message_templates ORDER BY name, id`));

route('GET', '/comms/history', 'comms', async () => q(`SELECT * FROM messages WHERE status='sent' ORDER BY sent_at DESC LIMIT 200`));

route('POST', '/comms/send', 'comms', async ({ body, user }) => {
  const v = parse(z.object({
    audience: s.text, member_id: s.idOpt, lead_id: s.idOpt, template_id: s.idOpt,
    channel: z.enum(['whatsapp', 'sms', 'email']).default('whatsapp'), body: s.text, subject: s.text,
    vars: z.record(z.string().nullable()).optional(), campaign_name: s.text,
  }), body);
  if (!v.audience && !v.member_id && !v.lead_id) throw bad('Choose who should receive this message');
  if (!v.body && !v.template_id) throw bad('Write a message or choose a template');
  const vars = Object.fromEntries(Object.entries(v.vars ?? {}).map(([k, x]) => [k, x ?? '']));
  return queueAudience({ ...v, audience: v.audience ?? 'all', vars, user_id: user.id });
});

/* ---------- Bulk sends ---------- */

route('GET', '/comms/campaigns', 'comms', async () => q(`
  SELECT c.*, t.name template_name, count(m.id) total,
    count(*) FILTER (WHERE m.status='sent') sent,
    count(*) FILTER (WHERE m.delivery_status IN ('delivered','read')) delivered,
    count(*) FILTER (WHERE m.delivery_status='read') read_count,
    count(*) FILTER (WHERE m.status='failed') failed,
    count(*) FILTER (WHERE m.status='queued') queued
  FROM campaigns c LEFT JOIN messages m ON m.campaign_id=c.id LEFT JOIN message_templates t ON t.id=c.template_id
  GROUP BY c.id, t.name ORDER BY c.id DESC LIMIT 100`));

route('POST', '/comms/campaigns/:id/process', 'comms', async ({ params }) => processCampaign(Number(params.id)));

route('POST', '/comms/campaigns/:id/retry', 'comms', async ({ params }) => {
  const r = await q(`UPDATE messages SET status='queued', error=NULL, claimed_at=NULL WHERE campaign_id=$1 AND status='failed' RETURNING id`, [params.id]);
  return { queued: r.length };
});

/* ---------- Individual messages ---------- */

route('POST', '/comms/messages/:id/sent', 'comms', async ({ params }) => {
  await q(`UPDATE messages SET status='sent', sent_at=now(), error=NULL WHERE id=$1`, [params.id]);
});
route('POST', '/comms/messages/:id/retry', 'comms', async ({ params }) => {
  await q(`UPDATE messages SET status='queued', error=NULL, claimed_at=NULL WHERE id=$1`, [params.id]);
  return { sent: await flushQueue([Number(params.id)]) };
});
route('DELETE', '/comms/messages/:id', 'comms', async ({ params }) => {
  await q(`DELETE FROM messages WHERE id=$1 AND status<>'sent'`, [params.id]);
});

/* ---------- Templates ---------- */

async function requireTwilio() {
  const cfg = await waConfig();
  if (!cfg) throw bad('Connect your Twilio account first (WhatsApp setup tab)');
  return cfg;
}

/** Sends a template for approval and remembers where it lives in Twilio. A resubmission needs a new name, because WhatsApp will not reuse the old one straight away. */
async function submitAndSave(cfg: WaConfig, t: any, changes: Record<string, unknown>, newName: boolean) {
  // Library templates go out under their exact name; other templates get a name made from theirs.
  const base = t.key && /^[a-z0-9_]+$/.test(t.key) ? t.key : templateSlug(t.name, t.id);
  const slug = newName ? `${base}_${Date.now().toString(36)}` : base;
  const r = await submitTemplate(cfg, t, slug);
  const saved = await update('message_templates', t.id, {
    ...changes, wa_template_name: slug, wa_template_id: r.id, wa_status: r.status, wa_rejected_reason: null, wa_category: r.category, wa_vars: null,
  });
  // The earlier copy is no longer used. Leaving it behind does no harm, so a failure here is only noted.
  if (isTwilioTemplate(t)) await deleteSubmittedTemplate(cfg, t.wa_template_id).catch((e) => console.error('[old template]', e));
  return saved;
}

route('POST', '/comms/templates', 'comms', async ({ body }) => insert('message_templates', parse(templateSchema, body)));

route('PUT', '/comms/templates/:id', 'comms', async ({ params, body }) => {
  const v = parse(templateSchema, body);
  const old = await one<any>('SELECT * FROM message_templates WHERE id=$1', [params.id]);
  if (!old) throw notFound('Template not found');
  if (isTwilioTemplate(old)) {
    if (v.category !== old.category || v.language !== old.language) throw bad('Category and language cannot change after a template is sent to WhatsApp. Create a new template instead.');
    // Renaming a blank ({{1}} to {{name}}) changes only this copy: the app fills the blanks by position. still has the wording it approved.
    const shape = (x: string | null | undefined) => (x ?? '').replace(/\{\{\s*\w+\s*\}\}/g, '{{}}');
    const changed = shape(v.body) !== shape(old.body) || shape(v.header) !== shape(old.header) || (v.footer ?? null) !== old.footer;
    if (changed) {
      // Twilio cannot change a template once it is submitted, so the new wording goes in as a new one.
      validateForWhatsApp(v);
      return submitAndSave(await requireTwilio(), { ...old, ...v }, v, true);
    }
  }
  return update('message_templates', params.id, v);
});

route('POST', '/comms/templates/sync', 'comms', async () => {
  const cfg = await requireTwilio();
  const local = await q<any>('SELECT id, key, body, wa_template_name, wa_template_id FROM message_templates');
  const remote = await listRemoteTemplates(cfg, local.filter(isTwilioTemplate).map((l) => l.wa_template_id));
  const byId = new Map(local.filter(isTwilioTemplate).map((l) => [l.wa_template_id, l]));
  // A template not linked yet matches Twilio's template of the same name, so one made in Twilio by hand is linked, not copied.
  const byName = new Map<string, any>();
  for (const l of local) {
    if (isTwilioTemplate(l)) continue;
    if (l.key) byName.set(l.key, l);
    if (l.wa_template_name) byName.set(l.wa_template_name, l);
  }
  // Names already in use here, so an older copy of a template is not imported next to it.
  const taken = new Set(local.filter(isTwilioTemplate).flatMap((l) => [l.key, l.wa_template_name]).filter(Boolean));
  let imported = 0;
  for (const r of remote) {
    const state = { wa_status: r.status, wa_template_id: r.id, wa_template_name: r.name, wa_rejected_reason: r.reason, wa_category: r.category };
    const linked = byId.get(r.id);
    if (linked) { await update('message_templates', linked.id, state); continue; }
    const match = byName.get(r.name);
    if (match) {
      // Only when both have the same number of blanks; otherwise the details would land in the wrong places.
      if (r.importable && blankNames(match.body).length === r.vars.length) {
        await update('message_templates', match.id, { ...state, wa_vars: JSON.stringify(r.vars) });
        byName.delete(r.name);
      }
      continue;
    }
    if (!r.importable || !r.body || taken.has(r.name)) continue;
    await insert('message_templates', {
      ...state, name: r.name.replace(/_/g, ' '), body: r.body, header: r.header, footer: r.footer,
      category: r.category === 'MARKETING' ? 'MARKETING' : 'UTILITY', language: r.language, wa_vars: JSON.stringify(r.vars),
    });
    imported++;
  }
  return { checked: remote.length, imported };
});

route('POST', '/comms/templates/:id/submit', 'comms', async ({ params }) => {
  const cfg = await requireTwilio();
  const t = await one<any>('SELECT * FROM message_templates WHERE id=$1', [params.id]);
  if (!t) throw notFound('Template not found');
  if (isTwilioTemplate(t) && t.wa_status !== 'REJECTED') throw bad('This template has already been sent to WhatsApp');
  validateForWhatsApp(t);
  // A template that was sent before (rejected, or approved with Meta directly) may still hold its old name on WhatsApp.
  return submitAndSave(cfg, t, {}, !!t.wa_template_name);
});

route('DELETE', '/comms/templates/:id', 'comms', async ({ params }) => {
  const t = await one<any>('SELECT * FROM message_templates WHERE id=$1', [params.id]);
  if (!t) throw notFound('Template not found');
  if (isTwilioTemplate(t)) await deleteSubmittedTemplate(await requireTwilio(), t.wa_template_id);
  await q('DELETE FROM message_templates WHERE id=$1', [params.id]);
  // An automatic message that was set to send it goes back to its built-in template (if that still exists).
  await q(`UPDATE settings SET auto_template_ids = COALESCE((SELECT jsonb_object_agg(k, v) FROM jsonb_each(auto_template_ids) e(k, v) WHERE v <> to_jsonb($1::int)), '{}')`, [t.id]);
});

/* ---------- WhatsApp connection (through Twilio) ---------- */

function webhookUrl(req: Request) {
  const host = req.headers.get('x-forwarded-host') || req.headers.get('host');
  return `https://${host}/api/whatsapp/webhook`;
}

/** Twilio can only reach a public address, so a computer running the app locally asks for no delivery reports. */
const isPublic = (url: string) => !/^(localhost|\[|\d+\.\d+\.\d+\.\d+$)/.test(new URL(url).hostname) && new URL(url).hostname.includes('.');

async function connectionView(req: Request) {
  const row = (await one<any>('SELECT * FROM whatsapp_settings'))!;
  return {
    connected: !!row.twilio_token_enc, account_sid: row.twilio_account_sid, from: row.twilio_from, service_sid: row.twilio_service_sid,
    display_phone: row.display_phone, verified_name: row.verified_name, quality_rating: row.quality_rating, connected_at: row.connected_at,
    webhook_url: row.webhook_url ?? webhookUrl(req), reports_on: !!row.webhook_url,
  };
}

route('GET', '/comms/whatsapp', 'comms', async ({ req }) => connectionView(req));

/**
 * Usage and limits for the WhatsApp number: its quality and daily limit, the Twilio balance, how many messages this app sent,
 * and whether Twilio recently refused messages because the account ran out of credit or was suspended.
 */
// Twilio's answer about the number changes slowly, so it is reused for this long before asking again.
const LIVE_TTL = 10 * 60_000;

route('GET', '/comms/whatsapp/status', 'comms', async ({ query }) => {
  const cfg = await waConfig();
  if (!cfg) return { connected: false };
  // The quality and limit come from the saved copy while it is fresh; the Refresh button (?refresh=1) always asks Twilio.
  const saved = await one<any>('SELECT wa_live, wa_live_at FROM whatsapp_settings');
  let live: Awaited<ReturnType<typeof liveNumberStatus>> | null = saved?.wa_live ?? null;
  let liveAt: string | null = saved?.wa_live_at ?? null;
  let error: string | null = null;
  const age = liveAt ? Date.now() - new Date(liveAt).getTime() : Infinity;
  if (query.get('refresh') === '1' || !live || age > LIVE_TTL) {
    try {
      live = await liveNumberStatus(cfg);
      liveAt = new Date().toISOString();
      await q('UPDATE whatsapp_settings SET wa_live=$1, wa_live_at=now()', [JSON.stringify(live)]);
    } catch (e: any) {
      error = String(e.message); // the saved copy, if any, is still shown
    }
  }
  const usage = await one<any>(`SELECT
      count(*) FILTER (WHERE sent_at > now() - interval '24 hours') sent_24h,
      count(*) FILTER (WHERE date_trunc('month', sent_at AT TIME ZONE 'Asia/Kolkata') = date_trunc('month', gym_today()::timestamp)) sent_month,
      count(*) FILTER (WHERE sent_at AT TIME ZONE 'Asia/Kolkata' >= gym_today()) sent_today
    FROM messages WHERE channel='whatsapp' AND status='sent' AND wa_message_id IS NOT NULL`);
  const refused = await one<any>(`SELECT count(*) n, max(created_at) last_at FROM messages WHERE channel='whatsapp' AND status='failed' AND error ~ '${NO_CREDIT}' AND created_at > now() - interval '7 days'`);
  return {
    connected: true, quality_rating: live?.quality_rating ?? null, tier: live?.tier ?? null, limit: live?.limit ?? null, balance: live?.balance ?? null, currency: live?.currency ?? null, live_at: liveAt, error,
    ...usage, refused_count: refused?.n ?? 0, refused_last_at: refused?.last_at ?? null, billing_url: 'https://console.twilio.com/us1/billing/manage-billing/billing-overview',
  };
});

/** What WhatsApp charged, month by month, as read from Twilio (and from Meta before the move) and kept as history. */
route('GET', '/comms/whatsapp/costs', 'comms', async () => {
  const [rows, state] = await Promise.all([costHistory(), one<any>('SELECT costs_synced_at, costs_error FROM whatsapp_settings')]);
  return { rows, synced_at: state?.costs_synced_at ?? null, error: state?.costs_error ?? null };
});

route('POST', '/comms/whatsapp/costs/sync', 'comms', async () => {
  const r = await syncWhatsAppCosts();
  if (!r) throw bad('Connect your Twilio account first (WhatsApp setup tab)');
  if (r.error) throw bad(`Could not read costs from Twilio. ${r.error}`);
  return r;
});

route('PUT', '/comms/whatsapp', 'settings', async ({ body, req, user }) => {
  const v = parse(z.object({
    account_sid: z.string().trim().regex(/^AC[0-9a-f]{32}$/i, 'must start with AC and be 34 characters'),
    auth_token: s.text,
    from: z.string().transform((x) => x.replace(/^whatsapp:/, '').replace(/[\s()-]/g, '')).pipe(z.string().regex(/^\+[1-9]\d{7,14}$/, 'must include the country code, like +919876543210')),
    service_sid: s.text,
  }), body);
  if (v.service_sid && !/^MG[0-9a-f]{32}$/i.test(v.service_sid)) throw bad('Messaging Service SID must start with MG and be 34 characters');
  const row = (await one<any>('SELECT * FROM whatsapp_settings'))!;
  const sameAccount = row.twilio_account_sid === v.account_sid;
  let token = v.auth_token;
  if (!token) {
    const saved = await waConfig();
    if (!saved || !sameAccount) throw bad('Please fill in: Auth Token');
    token = saved.token;
  }
  let info;
  try { info = await verifyConnection({ sid: v.account_sid, token, from: v.from, service: v.service_sid }); } catch (e: any) { throw bad(`Could not connect. ${e.message}`); }
  const url = webhookUrl(req);
  await update('whatsapp_settings', user.gym_id, {
    twilio_account_sid: v.account_sid, twilio_token_enc: encrypt(token), twilio_from: v.from, twilio_service_sid: v.service_sid ?? null, ...info, connected_at: new Date(),
    webhook_url: isPublic(url) ? url : null, wa_live: null, wa_live_at: null, costs_tried_at: null, costs_error: null,
  });
  // Approvals belong to one Twilio account. After moving from Meta or from another account, templates must be linked or sent for approval again.
  if (!sameAccount) {
    await q(`UPDATE message_templates SET wa_template_id=NULL, wa_status=NULL, wa_rejected_reason=NULL, wa_category=NULL, wa_vars=NULL`);
  }
  return connectionView(req);
});

/** One test message to one phone, to try Twilio (also on a free trial) before connecting. Nothing is saved, and members are not involved. */
route('POST', '/comms/whatsapp/test', 'settings', async ({ body }) => {
  const phone = z.string().transform((x) => x.replace(/^whatsapp:/, '').replace(/[\s()-]/g, '')).pipe(z.string().regex(/^\+[1-9]\d{7,14}$/, 'must include the country code, like +919876543210'));
  const v = parse(z.object({
    account_sid: z.string().trim().regex(/^AC[0-9a-f]{32}$/i, 'must start with AC and be 34 characters'),
    auth_token: s.reqText, to: phone, from: phone.nullish(),
  }), body);
  const gym = await one<any>('SELECT gym_name FROM settings');
  return sendTest({ sid: v.account_sid, token: v.auth_token }, {
    from: v.from ?? SANDBOX_NUMBER, to: v.to, text: `Test message from ${gym?.gym_name || 'your gym'}, sent by Kineto through Twilio. If you can read this, sending works.`,
  });
});

// The account and number stay, so connecting the same account again keeps its template approvals.
route('DELETE', '/comms/whatsapp', 'settings', async ({ user }) => {
  await update('whatsapp_settings', user.gym_id, { twilio_token_enc: null, connected_at: null, wa_live: null, wa_live_at: null });
});

/** Optional daily trigger. Reminders are also created whenever the owner opens the app. */
route('GET', '/cron/reminders', 'public', async ({ req }) => {
  const expected = process.env.CRON_SECRET;
  if (!expected || req.headers.get('authorization') !== `Bearer ${expected}`) throw notFound();
  // Each gym runs on its own, so one gym's problem does not stop the others' reminders.
  const gyms = await q<{ id: number }>('SELECT id FROM gyms WHERE active ORDER BY id');
  const results: Record<number, unknown> = {};
  for (const g of gyms) {
    results[g.id] = await asTenant(g.id, null, () => runAllAutomations()).catch((e) => ({ error: String(e?.message ?? e) }));
  }
  return { gyms: gyms.length, results };
});

import { one, q } from '../db';
import { fetchUsage, waConfig } from './whatsapp';

/** Matches a message error (as a Postgres pattern) that means the Twilio account is out of credit or suspended. */
export const NO_CREDIT = '[(]code (20005|30002|90010)[)]';

const HOUR = 3600_000;
// Cost figures change slowly, so the saved copy is reused this long.
// The Read from Twilio button on the Messages page reads Twilio straight away.
const COST_TTL = 3 * 24 * HOUR;

const gmtDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * Reads the last 45 days of cost from Twilio and saves each day and category. A day is written again each time,
 * so later corrections replace the earlier figures, while older days stay as history. Costs read from Meta
 * before the move to Twilio are kept separately (source 'meta') and never touched.
 * Returns null when WhatsApp is not connected.
 */
export async function syncWhatsAppCosts() {
  const cfg = await waConfig();
  if (!cfg) return null;
  const startDay = gmtDay(Date.now() - 45 * 24 * HOUR);
  try {
    const rows = await fetchUsage(cfg, startDay, gmtDay(Date.now()));
    // The report covers the whole window, so days now listed with nothing are cleared and the rest rewritten.
    await q(`DELETE FROM whatsapp_costs WHERE source='twilio' AND day >= $1::date`, [startDay]);
    for (const x of rows) {
      await q(`INSERT INTO whatsapp_costs (source, day, category, volume, cost, currency) VALUES ('twilio',$1,$2,$3,$4,$5)
               ON CONFLICT (gym_id, source, day, category) DO UPDATE SET volume=EXCLUDED.volume, cost=EXCLUDED.cost, currency=EXCLUDED.currency, synced_at=now()`,
        [x.day, x.category, x.volume, x.cost, x.currency]);
    }
    await q(`UPDATE whatsapp_settings SET costs_synced_at=now(), costs_tried_at=now(), costs_error=NULL`);
    return { days: new Set(rows.map((x) => x.day)).size, error: null as string | null };
  } catch (e: any) {
    const error = String(e.message ?? e).slice(0, 300);
    await q(`UPDATE whatsapp_settings SET costs_tried_at=now(), costs_error=$1`, [error]);
    return { days: 0, error };
  }
}

/** Used when the owner opens the dashboard: reads Twilio again only when the saved costs are 3 days old (hourly after an error), so it never slows each visit. */
export async function syncWhatsAppCostsIfStale() {
  const row = await one<{ costs_tried_at: string | null; costs_error: string | null; connected: boolean }>(
    `SELECT costs_tried_at, costs_error, twilio_token_enc IS NOT NULL AS connected FROM whatsapp_settings`);
  if (!row?.connected) return;
  const age = row.costs_tried_at ? Date.now() - new Date(row.costs_tried_at).getTime() : Infinity;
  if (age < (row.costs_error ? HOUR : COST_TTL)) return;
  await syncWhatsAppCosts();
}

/** Cost per month and category for the last six months, newest first, for the history table. */
export const costHistory = () => q(`
  SELECT to_char(date_trunc('month', day), 'YYYY-MM') AS month, source, category, sum(volume)::int AS volume, sum(cost) AS cost, max(currency) AS currency
  FROM whatsapp_costs WHERE day >= (date_trunc('month', gym_today()::timestamp) - interval '5 months')::date
  GROUP BY 1, 2, 3 ORDER BY 1 DESC, 2 DESC, 3`);

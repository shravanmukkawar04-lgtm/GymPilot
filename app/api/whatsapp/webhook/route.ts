import { NextRequest } from 'next/server';
import { asTenant, one, q } from '@/lib/db';
import { decrypt, validSignature } from '@/lib/services/whatsapp';

export const dynamic = 'force-dynamic';

const RANK: Record<string, number> = { sent: 1, delivered: 2, read: 3 };

/** What the owner can do about the most common delivery failures. */
const REASONS: Record<string, string> = {
  '63016': 'WhatsApp only allows an approved template here',
  '63024': 'This number cannot receive WhatsApp messages',
  '63049': 'WhatsApp chose not to deliver this marketing message',
  '21610': 'This person asked not to receive messages',
  '30002': 'The Twilio account is suspended or out of credit',
};

/** An empty TwiML answer: Twilio would send any other text back to the member as a reply. */
const done = () => new Response('<?xml version="1.0" encoding="UTF-8"?><Response></Response>', { headers: { 'Content-Type': 'text/xml' } });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Saves a delivery report. Returns false when the message is not in the database (yet). */
async function saveReport(p: URLSearchParams) {
  const id = p.get('MessageSid')!, status = (p.get('EventType') === 'READ' ? 'read' : p.get('MessageStatus') ?? '').toLowerCase();
  if (!(await one('SELECT 1 FROM messages WHERE wa_message_id=$1', [id]))) return false;
  if (status === 'failed' || status === 'undelivered') {
    const code = p.get('ErrorCode');
    const reason = (code && REASONS[code]) || p.get('ChannelStatusMessage') || 'WhatsApp could not deliver this message';
    await q(`UPDATE messages SET status='failed', delivery_status='failed', error=$2 WHERE wa_message_id=$1`, [id, `${reason.slice(0, 450)}${code ? ` (code ${code})` : ''}`]);
  } else if (RANK[status]) {
    // Reports can arrive out of order, so a later state is never overwritten by an earlier one.
    const lower = Object.keys(RANK).filter((k) => RANK[k] < RANK[status]);
    await q(`UPDATE messages SET delivery_status=$2 WHERE wa_message_id=$1 AND (delivery_status IS NULL OR delivery_status = ANY($3))`, [id, status, lower]);
  }
  return true;
}

/**
 * Delivery reports and replies from Twilio. One address serves every gym: each event is matched to a gym by its
 * Twilio account and WhatsApp number, and must be signed with that gym's Auth Token.
 * Members who reply STOP are removed from bulk messages.
 */
export async function POST(req: NextRequest) {
  const p = new URLSearchParams(await req.text());
  const report = p.has('MessageStatus');
  // A report is about a message the gym sent; anything else is a message sent to the gym.
  const number = (p.get(report ? 'From' : 'To') ?? '').replace(/^whatsapp:/, '');
  const gyms = await q<any>(
    `SELECT w.gym_id, w.twilio_token_enc, w.webhook_url FROM whatsapp_settings w JOIN gyms g ON g.id=w.gym_id
     WHERE w.twilio_account_sid=$1 AND w.twilio_from=$2 AND w.twilio_token_enc IS NOT NULL AND g.active`, [p.get('AccountSid'), number]);
  const here = `https://${req.headers.get('x-forwarded-host') || req.headers.get('host')}${req.nextUrl.pathname}${req.nextUrl.search}`;
  const signature = req.headers.get('x-twilio-signature');
  const trusted = gyms.filter((g) => {
    const token = decrypt(g.twilio_token_enc);
    return [here, g.webhook_url].some((url) => url && validSignature(url, p, signature, token));
  });
  if (!trusted.length) return new Response('Invalid signature', { status: 403 });

  if (report) {
    if (!p.get('MessageSid')) return done();
    // A report can overtake the request that sent the message, whose changes are not saved until it finishes. Look again for a few seconds.
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt) await wait(2000);
      for (const g of trusted) if (await asTenant(g.gym_id, null, () => saveReport(p))) return done();
    }
    return done();
  }

  const phone = (p.get('WaId') || p.get('From') || '').replace(/\D/g, '');
  // Someone who hides their number has no phone here, and must not match members without one.
  if (/^\s*stop\s*$/i.test(p.get('Body') ?? '') && phone.length >= 10) {
    for (const g of trusted) {
      await asTenant(g.gym_id, null, () => q(`UPDATE members SET whatsapp_opt_out=true WHERE right(regexp_replace(phone,'\\D','','g'),10) = right($1,10)`, [phone]));
    }
  }
  return done();
}

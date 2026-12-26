'use client';
import { Suspense, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { AlertCircle, CheckCheck, CheckCircle2, ExternalLink, Link2, MessageCircle, PartyPopper, Pencil, Plus, RefreshCw, Send, Trash2 } from 'lucide-react';
import { api, fmtDate, fmtDateTime, inr, toast, useApi, waLink } from '@/lib/client';
import { PhoneMock, SAMPLE_VALUES, WaStatus } from '@/components/whatsapp-preview';
import { Badge, Button, Card, Confirm, Empty, ErrorNote, FormFields, FormModal, Loading, MemberPicker, Modal, PageHeader, StatusBadge, Table, Tabs, WaText } from '@/components/ui';

const AUDIENCES = [
  { key: 'active', label: 'All active members' }, { key: 'all', label: 'Everyone' }, { key: 'expiring', label: 'Ending in 7 days' },
  { key: 'dues', label: 'Owes money' }, { key: 'expired', label: 'Expired' }, { key: 'inactive', label: 'Stopped coming' },
  { key: 'birthdays', label: 'Birthday today' }, { key: 'leads', label: 'Open enquiries' },
];
const CHANNELS = [{ value: 'whatsapp', label: 'WhatsApp' }, { value: 'sms', label: 'SMS' }, { value: 'email', label: 'Email' }];
const HOLIDAY_PRESETS = [{ key: 'holiday_closed', label: 'Gym closed' }, { key: 'holiday_timings', label: 'Changed timings' }, { key: 'holiday_wishes', label: 'Festival wishes' }];
const VAR = /\{\{\s*(\w+)\s*\}\}/g;

const blanks = (body: string, auto: string[]) => [...new Set([...body.matchAll(VAR)].map((m) => m[1]))].filter((v) => !auto.includes(v));
const pretty = (v: string) => v.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
const fill = (body: string, values: Record<string, string>) => body.replace(VAR, (m, k) => values[k] || SAMPLE_VALUES[k] || m);
const isReady = (t: any) => !!t?.wa_template_id && t.wa_status === 'APPROVED';
/** A template's text with its blanks' names left out. WhatsApp sees blanks by position, so renaming one changes nothing it approved. */
const shape = (x: string | null | undefined) => (x ?? '').replace(VAR, '{{}}');
const fmtClock = (t: string) => { const [h, m] = t.split(':').map(Number); return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'AM' : 'PM'}`; };

const CATEGORY_LABEL: Record<string, string> = { UTILITY: 'Utility', MARKETING: 'Marketing', AUTHENTICATION: 'Authentication' };

/** The category Meta gave the template. Meta bills marketing messages at a higher rate, so a change from the one chosen here is flagged. */
function CategoryNote({ t }: { t: any }) {
  if (!t.wa_category) return null;
  const same = t.wa_category === t.category;
  return (
    <span className="mt-1 flex flex-wrap items-center gap-1.5">
      <Badge tone={same ? (t.wa_category === 'MARKETING' ? 'amber' : 'green') : 'red'}>Meta: {CATEGORY_LABEL[t.wa_category] ?? t.wa_category}</Badge>
      {!same && <span className="text-rose text-xs">Meta changed this from {t.category === 'MARKETING' ? 'Marketing' : 'Utility'}{t.wa_category === 'MARKETING' ? ' and bills it at the marketing rate' : ''}</span>}
    </span>
  );
}

/* ---------- Ready to send ---------- */

function Queue({ d, reload }: { d: any; reload: () => void }) {
  const act = async (fn: () => Promise<unknown>) => { try { await fn(); reload(); } catch (e: any) { toast(e.message, 'error'); } };
  return (
    <Card pad={false} title="Ready to send" subtitle="These need one click each: WhatsApp opens with the message typed in, then you press send.">
      <Table rows={d.queue} empty={<Empty icon={CheckCheck} title="Nothing to send right now" text="Expiry, payment and birthday reminders appear here each day." />}
        cols={[
          { key: 'to_name', label: 'To', render: (r) => <span><span className="block font-medium text-ink">{r.to_name}</span><span className="text-muted text-[13px]">{r.phone ?? r.email}</span></span> },
          { key: 'body', label: 'Message', render: (r) => <span className="block min-w-64 max-w-md whitespace-normal text-[13px] leading-snug"><WaText text={r.body} />{r.error && <span className="block text-rose mt-1">{r.error}</span>}</span> },
          { key: 'status', label: 'Status', render: (r) => <StatusBadge status={r.status} /> },
          { key: 'a', label: '', align: 'right', render: (r) => (
            <span className="inline-flex gap-1.5">
              {r.channel === 'whatsapp'
                ? <Button size="sm" variant="primary" href={waLink(r.phone, r.body)} target="_blank" rel="noreferrer" onClick={() => setTimeout(() => act(() => api(`/comms/messages/${r.id}/sent`, { body: {} })), 400)}><MessageCircle /> WhatsApp</Button>
                : <Button size="sm" onClick={() => act(() => api(`/comms/messages/${r.id}/retry`, { body: {} }))}>Send</Button>}
              <Button size="sm" variant="ghost" aria-label="Discard" onClick={() => act(() => api(`/comms/messages/${r.id}`, { method: 'DELETE' }))}><Trash2 /></Button>
            </span>) },
        ]} />
    </Card>
  );
}

/* ---------- Bulk progress ---------- */

function Progress({ campaign, total, onClose }: { campaign: number; total: number; onClose: () => void }) {
  const [state, setState] = useState({ sent: 0, failed: 0, remaining: total, done: false, error: null as string | null });
  const started = useRef(false);
  const stop = useRef(false);
  if (!started.current) {
    started.current = true;
    (async () => {
      let sent = 0, failed = 0;
      while (!stop.current) {
        try {
          const r = await api(`/comms/campaigns/${campaign}/process`, { body: {} });
          sent += r.sent; failed += r.failed;
          setState((s) => ({ ...s, sent, failed, remaining: r.remaining }));
          if (r.stalled) { setState((s) => ({ ...s, done: true, error: 'This template is no longer approved, so sending stopped.' })); return; }
          if (r.remaining === 0) break;
        } catch (e: any) { setState((s) => ({ ...s, done: true, error: e.message })); return; }
      }
      setState((s) => ({ ...s, done: true }));
    })();
  }
  const finished = state.sent + state.failed;
  const pct = total ? Math.round((finished / total) * 100) : 100;
  return (
    <Modal title={state.done ? 'Sending finished' : 'Sending messages…'} subtitle={state.done ? undefined : 'Keep this page open until it finishes.'} onClose={() => { stop.current = true; onClose(); }}>
      <div className="h-2.5 rounded-full bg-slate-soft overflow-hidden"><div className="h-full bg-brand transition-all" style={{ width: `${pct}%` }} /></div>
      <div className="flex justify-between mt-2 tabular-nums"><span><b className="text-ink">{state.sent}</b> sent</span>{state.failed > 0 && <span className="text-rose">{state.failed} failed</span>}<span className="text-muted">{state.remaining} left</span></div>
      {state.error && <div className="mt-3"><ErrorNote message={state.error} /></div>}
      <div className="flex justify-end mt-4"><Button variant={state.done ? 'primary' : 'secondary'} onClick={() => { stop.current = true; onClose(); }}>{state.done ? 'Done' : 'Pause'}</Button></div>
    </Modal>
  );
}

/* ---------- New message ---------- */

function Compose({ d, onDone, openSetup }: { d: any; onDone: (toCampaigns: boolean) => void; openSetup: () => void }) {
  const [to, setTo] = useState('active');
  const [member, setMember] = useState<any>(null);
  const [channel, setChannel] = useState('whatsapp');
  const [templateId, setTemplateId] = useState('');
  const [text, setText] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [confirm, setConfirm] = useState(false);
  const [running, setRunning] = useState<{ id: number; total: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const template = d.templates.find((t: any) => String(t.id) === templateId) ?? null;
  const body = template?.body ?? text;
  const fields = blanks(body, d.auto_vars);
  const count = to === 'one' ? (member ? 1 : 0) : d.audiences[to] ?? 0;
  const missing = fields.some((f) => !values[f]?.trim());
  const automatic = channel === 'whatsapp' ? d.channels.whatsapp_api && isReady(template) : !!d.channels[channel];
  const shown = fill(body, { gym_name: d.gym_name, ...Object.fromEntries(fields.map((f) => [f, displayValue(f, values[f])])) });

  function displayValue(f: string, v?: string) {
    if (!v) return '';
    if (f.endsWith('_date')) return fmtDate(v);
    if (f.endsWith('_time')) return fmtClock(v);
    return v;
  }

  const send = async () => {
    setErr(null);
    const vars = Object.fromEntries(fields.map((f) => [f, displayValue(f, values[f])]));
    const r = await api('/comms/send', { body: { channel, template_id: template?.id ?? null, body: template ? null : text, vars, ...(to === 'one' ? { member_id: member } : { audience: to }) } });
    if (r.campaign_id && r.automatic && r.queued) { setRunning({ id: r.campaign_id, total: r.queued }); return; }
    toast(r.sent ? 'Message sent' : `${r.queued} message${r.queued === 1 ? '' : 's'} added to Ready to send`);
    onDone(false);
  };

  const quick = (key: string) => {
    const t = d.templates.find((x: any) => x.key === key);
    if (t) { setTemplateId(String(t.id)); setTo('active'); setChannel('whatsapp'); }
  };

  return (
    <div className="grid lg:grid-cols-5 gap-4 items-start">
      <Card className="lg:col-span-3" title="Send a message">
        <div className="flex flex-wrap items-center gap-2 bg-amber-soft rounded-lg p-3 mb-4">
          <PartyPopper className="size-4 text-amber" /><span className="font-medium text-ink mr-1">Holiday message</span>
          {HOLIDAY_PRESETS.map((p) => <Button key={p.key} size="sm" onClick={() => quick(p.key)}>{p.label}</Button>)}
        </div>

        <label className="block text-[13px] font-medium text-ink mb-1.5">1. Who should get this?</label>
        <div className="flex flex-wrap gap-1.5 mb-4">
          {[...AUDIENCES, { key: 'one', label: 'One person' }].map((a) => (
            <button type="button" key={a.key} onClick={() => setTo(a.key)} className={`h-8 px-3 rounded-full text-[13px] font-medium ${to === a.key ? 'bg-ink text-white' : 'bg-canvas text-muted hover:text-ink'}`}>
              {a.label}{a.key !== 'one' && <span className="ml-1 opacity-70 tabular-nums">{d.audiences[a.key]}</span>}
            </button>
          ))}
        </div>
        {to === 'one' && <div className="mb-4"><MemberPicker value={member} onChange={setMember} required /></div>}

        <div className="grid sm:grid-cols-3 gap-3 mb-4">
          <div className="sm:col-span-2">
            <label htmlFor="tpl" className="block text-[13px] font-medium text-ink mb-1">2. Choose a template</label>
            <select id="tpl" className="input" value={templateId} onChange={(e) => { setTemplateId(e.target.value); setValues({}); }}>
              <option value="">Write my own message</option>
              {d.templates.map((t: any) => <option key={t.id} value={t.id}>{t.name}{t.wa_status === 'APPROVED' ? ' ✓' : ''}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="chn" className="block text-[13px] font-medium text-ink mb-1">Send by</label>
            <select id="chn" className="input" value={channel} onChange={(e) => setChannel(e.target.value)}>{CHANNELS.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}</select>
          </div>
        </div>

        {!template && (
          <div className="mb-4">
            <label htmlFor="msg" className="block text-[13px] font-medium text-ink mb-1">Message</label>
            <textarea id="msg" rows={4} className="input" value={text} onChange={(e) => setText(e.target.value)} />
            <p className="text-muted text-xs mt-1">You can use {'{{name}} {{package}} {{expiry_date}} {{days_left}} {{amount_due}} {{gym_name}}'}</p>
          </div>
        )}

        {fields.length > 0 && (
          <div className="mb-4">
            <div className="text-[13px] font-medium text-ink mb-1.5">3. Fill in the details</div>
            <div className="grid sm:grid-cols-2 gap-3">
              {fields.map((f) => (
                <div key={f}>
                  <label htmlFor={`v-${f}`} className="block text-[13px] text-muted mb-1">{pretty(f)}</label>
                  <input id={`v-${f}`} className="input" type={f.endsWith('_date') ? 'date' : f.endsWith('_time') ? 'time' : 'text'} value={values[f] ?? ''} onChange={(e) => setValues({ ...values, [f]: e.target.value })} />
                </div>
              ))}
            </div>
          </div>
        )}

        {channel === 'whatsapp' && (
          automatic
            ? <p className="flex items-center gap-2 text-brand-dark mb-3"><CheckCircle2 className="size-4 shrink-0" /> Sends automatically from your WhatsApp Business number. Twilio bills your account per message.</p>
            : d.channels.whatsapp_api
              ? <p className="text-amber mb-3">{template ? 'This template is not approved yet.' : 'Your own wording cannot be sent in bulk through WhatsApp Business.'} Messages will wait in Ready to send for one-click sending. Use an approved template to send automatically.</p>
              : <p className="text-muted mb-3">WhatsApp Business is not connected, so these will wait in Ready to send for one-click sending. <button type="button" className="text-brand underline" onClick={openSetup}>Connect it</button></p>
        )}
        {channel !== 'whatsapp' && !d.channels[channel] && <p className="text-amber mb-3">{channel === 'sms' ? 'SMS' : 'Email'} is not set up yet, so these will stay in Ready to send. See the README to connect it.</p>}
        {err && <div className="mb-3"><ErrorNote message={err} /></div>}

        <div className="flex items-center justify-between gap-3">
          <span className="text-muted tabular-nums">{count} {count === 1 ? 'person' : 'people'} selected</span>
          <Button variant="primary" disabled={count === 0 || !body.trim() || missing} onClick={() => setConfirm(true)}><Send /> {automatic ? `Send to ${count}` : 'Prepare messages'}</Button>
        </div>
      </Card>

      <Card className="lg:col-span-2 lg:sticky lg:top-0" title="Preview" subtitle="How it looks on a member’s phone">
        <PhoneMock gymName={d.gym_name} header={template?.header} body={shown} footer={template?.footer} />
      </Card>

      {confirm && <Confirm title={automatic ? `Send to ${count} ${count === 1 ? 'person' : 'people'}?` : 'Prepare these messages?'} text={automatic ? 'Messages go out immediately and cannot be recalled.' : 'They will be added to Ready to send.'} confirmLabel={automatic ? 'Send now' : 'Prepare'}
        onClose={() => setConfirm(false)} onConfirm={async () => { try { await send(); } catch (e: any) { setErr(e.message); } }} />}
      {running && <Progress campaign={running.id} total={running.total} onClose={() => { setRunning(null); onDone(true); }} />}
    </div>
  );
}

/* ---------- Templates ---------- */

function TemplateEditor({ t, d, onClose, onDone }: { t: any; d: any; onClose: () => void; onDone: () => void }) {
  const submitted = !!t.wa_template_id;
  const [v, setV] = useState<any>({ category: 'UTILITY', language: 'en', ...t });
  const [custom, setCustom] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);

  const insert = (name: string) => {
    const el = box.current;
    const at = el?.selectionStart ?? (v.body ?? '').length;
    const body = v.body ?? '';
    setV({ ...v, body: `${body.slice(0, at)}{{${name}}}${body.slice(at)}` });
    el?.focus();
  };
  const save = async (submit: boolean) => {
    setBusy(true); setErr(null);
    try {
      const saved = await api(t.id ? `/comms/templates/${t.id}` : '/comms/templates', { method: t.id ? 'PUT' : 'POST', body: v });
      if (submit) await api(`/comms/templates/${saved.id}/submit`, { body: {} });
      toast(submit ? 'Sent to Meta for approval' : 'Template saved');
      onDone(); onClose();
    } catch (e: any) { setErr(e.message); setBusy(false); }
  };
  const preview = fill(v.body ?? '', { gym_name: d.gym_name, holiday_name: 'Diwali', holiday_date: '8 Nov', reopen_date: '10 Nov', open_time: '7 AM', close_time: '12 PM' });
  const canSubmit = d.channels.whatsapp_api && (!submitted || t.wa_status === 'REJECTED');
  const needsReapproval = submitted && t.wa_status !== 'REJECTED' && (shape(v.body) !== shape(t.body) || shape(v.header) !== shape(t.header) || (v.footer || null) !== (t.footer || null));
  const numbered = /\{\{\s*\d+\s*\}\}/.test(v.body ?? '');

  return (
    <Modal wide title={t.id ? 'Edit template' : 'Create a template'} subtitle="Write once, reuse whenever you send." onClose={onClose}>
      <div className="grid md:grid-cols-5 gap-5">
        <div className="md:col-span-3">
          <FormFields values={v} set={(n, x) => setV({ ...v, [n]: x })} fields={[
            { name: 'name', label: 'Template name', required: true, full: true, placeholder: 'Republic Day closure' },
            { name: 'category', label: 'Type', type: 'select', required: true, options: [{ value: 'UTILITY', label: 'Information' }, { value: 'MARKETING', label: 'Greeting or offer' }], help: 'Closures and timings are information. Wishes and offers cost more on WhatsApp.' },
            { name: 'language', label: 'Language', type: 'select', required: true, options: [{ value: 'en', label: 'English' }, { value: 'hi', label: 'Hindi' }, { value: 'mr', label: 'Marathi' }] },
            { name: 'header', label: 'Heading (optional)', full: true },
          ]} />
          <label htmlFor="tbody" className="block text-[13px] font-medium text-ink mt-3.5 mb-1">Message<span className="text-rose"> *</span></label>
          <textarea id="tbody" ref={box} rows={5} className="input" value={v.body ?? ''} onChange={(e) => setV({ ...v, body: e.target.value })} />
          {numbered && (
            <p className="text-amber text-xs mt-1.5">
              This template has numbered blanks, so the app cannot tell what goes in them. Replace each number with what it holds, like {'{{name}}'} or {'{{expiry_date}}'}, so automatic messages fill it in.
              {submitted && ' Renaming blanks keeps the WhatsApp approval.'}
            </p>
          )}
          <div className="flex flex-wrap gap-1.5 mt-2">
            {[...d.auto_vars, 'holiday_name', 'holiday_date', 'reopen_date'].map((x: string) => <button type="button" key={x} onClick={() => insert(x)} className="h-7 px-2.5 rounded-md bg-canvas text-[12px] font-medium text-muted hover:text-ink">+ {pretty(x)}</button>)}
          </div>
          <div className="flex gap-2 mt-2">
            <input className="input !h-8 text-[13px]" aria-label="New blank name" placeholder="Add your own blank, like offer_price" value={custom} onChange={(e) => setCustom(e.target.value.toLowerCase().replace(/[^a-z0-9]+/g, '_'))} />
            <Button size="sm" disabled={!custom} onClick={() => { insert(custom.replace(/^_+|_+$/g, '')); setCustom(''); }}>Add</Button>
          </div>
          <div className="mt-3.5"><FormFields values={v} set={(n, x) => setV({ ...v, [n]: x })} fields={[{ name: 'footer', label: 'Footer (optional)', full: true, placeholder: 'Reply STOP to opt out' }]} /></div>
        </div>
        <div className="md:col-span-2">
          <div className="text-[13px] font-medium text-ink mb-1.5">Preview</div>
          <PhoneMock gymName={d.gym_name} header={v.header} body={preview} footer={v.footer} />
          <p className="text-muted text-xs mt-2">WhatsApp needs a word before the first blank and after the last one, and no two blanks side by side.</p>
        </div>
      </div>
      {err && <div className="mt-4"><ErrorNote message={err} /></div>}
      <div className="flex flex-wrap justify-end gap-2 mt-5">
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button disabled={busy || !v.name || !v.body} onClick={() => save(false)}>{needsReapproval ? 'Save and send for re-approval' : 'Save'}</Button>
        {canSubmit && <Button variant="primary" disabled={busy || !v.name || !v.body} onClick={() => save(true)}>Save and send for approval</Button>}
      </div>
    </Modal>
  );
}

function Templates({ d, reload, openSetup }: { d: any; reload: () => void; openSetup: () => void }) {
  const [edit, setEdit] = useState<any>(null);
  const [del, setDel] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<any>, ok: string | ((r: any) => string)) => {
    setBusy(true);
    try { const r = await fn(); toast(typeof ok === 'string' ? ok : ok(r)); reload(); } catch (e: any) { toast(e.message, 'error'); }
    setBusy(false);
  };
  return (
    <Card pad={false} title="Message templates" subtitle="WhatsApp only allows bulk sending with templates Meta has approved, usually within a day"
      action={<span className="flex flex-wrap justify-end gap-2">
        {d.channels.whatsapp_api && <Button disabled={busy} onClick={() => run(() => api('/comms/templates/sync', { body: {} }), (r) => `Checked ${r.checked} templates in Twilio${r.imported ? `, ${r.imported} imported` : ''}`)}><RefreshCw /> Check approval</Button>}
        <Button variant="primary" onClick={() => setEdit({})}><Plus /> Create template</Button>
      </span>}>
      {!d.channels.whatsapp_api && <p className="mx-4 mb-3 bg-canvas rounded-lg p-3">Connect Twilio to send templates for approval. <button className="text-brand underline" onClick={openSetup}>Connect now</button></p>}
      <Table rows={d.templates} onRow={setEdit}
        cols={[
          { key: 'name', label: 'Name', render: (r) => <span><span className="block font-medium text-ink">{r.name}</span><span className="text-muted text-[13px]">{r.category === 'MARKETING' ? 'Greeting or offer' : 'Information'}</span><CategoryNote t={r} /></span> },
          { key: 'body', label: 'Message', render: (r) => <span className="block min-w-64 max-w-lg whitespace-normal text-[13px] leading-snug"><WaText text={r.body} />{r.wa_rejected_reason && <span className="block text-rose mt-1">Rejected: {r.wa_rejected_reason}</span>}</span> },
          { key: 'wa', label: 'WhatsApp', render: (r) => <WaStatus t={r} /> },
          { key: 'a', label: '', align: 'right', render: (r) => (
            <span className="inline-flex gap-1.5" onClick={(e) => e.stopPropagation()}>
              {d.channels.whatsapp_api && (!r.wa_template_id || r.wa_status === 'REJECTED') && <Button size="sm" disabled={busy} onClick={() => run(() => api(`/comms/templates/${r.id}/submit`, { body: {} }), 'Sent to Meta for approval')}>Send for approval</Button>}
              <Button size="sm" variant="ghost" aria-label="Edit template" onClick={() => setEdit(r)}><Pencil /></Button>
              <Button size="sm" variant="ghost" aria-label="Delete template" onClick={() => setDel(r)}><Trash2 /></Button>
            </span>) },
        ]} />
      {edit && <TemplateEditor t={edit} d={d} onClose={() => setEdit(null)} onDone={reload} />}
      {del && <Confirm danger title={`Delete "${del.name}"?`} confirmLabel="Delete"
        text={[
          del.wa_template_id?.startsWith('HX') ? 'It will also be deleted from your Twilio account.' : 'This cannot be undone.',
          (del.key || Object.values(d.auto_template_ids ?? {}).includes(del.id)) && 'An automatic message uses it. After deleting, choose another template for it in Settings, under Automatic messages, or it stops being sent.',
        ].filter(Boolean).join(' ')} onClose={() => setDel(null)} onConfirm={async () => { await api(`/comms/templates/${del.id}`, { method: 'DELETE' }); toast('Template deleted'); reload(); }} />}
    </Card>
  );
}

/* ---------- Bulk sends ---------- */

function Campaigns() {
  const { data, reload } = useApi<any[]>('/comms/campaigns');
  const [running, setRunning] = useState<{ id: number; total: number } | null>(null);
  if (!data) return <Loading />;
  const auto = data.filter((c) => c.total > 0);
  return (
    <Card pad={false} title="Bulk sends" subtitle="Delivered and Read need the app on a public HTTPS address">
      <Table rows={auto} empty={<Empty icon={Send} title="No bulk messages sent yet" />}
        cols={[
          { key: 'name', label: 'Message', render: (r) => <span className="font-medium text-ink">{r.name}</span> },
          { key: 'created_at', label: 'When', render: (r) => fmtDateTime(r.created_at) },
          { key: 'total', label: 'People', align: 'right' },
          { key: 'sent', label: 'Sent', align: 'right' },
          { key: 'delivered', label: 'Delivered', align: 'right' },
          { key: 'read_count', label: 'Read', align: 'right' },
          { key: 'failed', label: 'Failed', align: 'right', render: (r) => r.failed ? <span className="text-rose font-medium">{r.failed}</span> : 0 },
          { key: 'a', label: '', align: 'right', render: (r) => (
            <span className="inline-flex gap-1.5">
              {r.mode === 'automatic' && r.queued > 0 && <Button size="sm" variant="primary" onClick={() => setRunning({ id: r.id, total: r.queued })}>Continue</Button>}
              {r.mode === 'automatic' && r.failed > 0 && <Button size="sm" onClick={async () => { const x = await api(`/comms/campaigns/${r.id}/retry`, { body: {} }); setRunning({ id: r.id, total: x.queued }); }}>Retry failed</Button>}
            </span>) },
        ]} />
      {running && <Progress campaign={running.id} total={running.total} onClose={() => { setRunning(null); reload(); }} />}
    </Card>
  );
}

function History() {
  const { data } = useApi<any[]>('/comms/history');
  if (!data) return <Loading />;
  const LABEL: Record<string, string> = { sent: 'Sent', delivered: 'Delivered', read: 'Read' };
  return (
    <Card pad={false}>
      <Table rows={data} empty={<Empty title="No messages sent yet" />}
        cols={[
          { key: 'sent_at', label: 'Sent', render: (r) => fmtDateTime(r.sent_at) },
          { key: 'to_name', label: 'To', render: (r) => <span className="font-medium text-ink">{r.to_name}</span> },
          { key: 'channel', label: 'By', render: (r) => <span className="capitalize">{r.channel}</span> },
          { key: 'delivery_status', label: 'Status', render: (r) => r.delivery_status ? <Badge tone={r.delivery_status === 'read' ? 'green' : 'blue'}>{LABEL[r.delivery_status] ?? r.delivery_status}</Badge> : <Badge>Opened by you</Badge> },
          { key: 'billing_category', label: 'Type', render: (r) => r.billing_category
            ? <Badge tone={r.billing_category === 'marketing' ? 'amber' : r.billable === false ? 'gray' : 'green'}>{r.billing_category[0].toUpperCase() + r.billing_category.slice(1)}{r.billable === false ? ' (free)' : ''}</Badge> : <span className="text-muted">—</span> },
          { key: 'body', label: 'Message', render: (r) => <span className="block min-w-64 max-w-xl whitespace-normal text-[13px] leading-snug"><WaText text={r.body} /></span> },
        ]} />
    </Card>
  );
}

/* ---------- WhatsApp setup ---------- */

function Copyable({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-[13px] text-muted mb-1">{label}</div>
      <div className="flex gap-2">
        <code className="flex-1 min-w-0 bg-canvas rounded-lg px-3 py-2 text-[13px] break-all">{value}</code>
        <Button size="sm" onClick={() => { navigator.clipboard.writeText(value); toast('Copied'); }}>Copy</Button>
      </div>
    </div>
  );
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** What messages cost, month by month. Saved each time it is read, so it stays as history, including what Meta charged before Twilio. */
function CostHistory() {
  const { data, error, reload } = useApi('/comms/whatsapp/costs');
  const [busy, setBusy] = useState(false);
  if (error) return <ErrorNote message={error} retry={reload} />;
  if (!data) return null;
  const money = (n: number, c?: string | null) => (!c || c === 'INR' ? inr(n) : `${c} ${new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 }).format(n)}`);
  // Meta's older charges can be in another currency, so they are never added to Twilio's.
  const months = [...new Set<string>(data.rows.map((r: any) => `${r.month}|${r.source}`))];
  const refresh = async () => {
    setBusy(true);
    try { const r = await api('/comms/whatsapp/costs/sync', { body: {} }); toast(`Costs updated from Twilio (${r.days} day${r.days === 1 ? '' : 's'} of charges)`); reload(); }
    catch (e: any) { toast(e.message, 'error'); reload(); }
    setBusy(false);
  };
  return (
    <div className="mt-4 pt-4 border-t border-line">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div>
          <div className="font-semibold text-ink">Message cost</div>
          <div className="text-muted text-[13px]">{data.synced_at ? `Read from Twilio on ${fmtDateTime(data.synced_at)}. Covers everything this Twilio account sent. Updated automatically every 3 days, or press Read from Twilio.` : 'Not read from Twilio yet.'}</div>
        </div>
        <Button size="sm" disabled={busy} onClick={refresh}><RefreshCw /> Read from Twilio</Button>
      </div>
      {data.error && <p className="text-amber text-[13px] mb-2">Last attempt failed: {data.error}</p>}
      {!months.length ? <p className="text-muted text-[13px]">No charges recorded yet.</p> : (
        <Table rows={months.map((m) => ({ id: m, month: m.split('|')[0], source: m.split('|')[1], rows: data.rows.filter((r: any) => `${r.month}|${r.source}` === m) }))}
          cols={[
            { key: 'month', label: 'Month', render: (r) => <span className="font-medium text-ink">{MONTHS[Number(r.month.slice(5)) - 1]} {r.month.slice(0, 4)}{r.source === 'meta' && <span className="text-muted font-normal"> (Meta)</span>}</span> },
            { key: 'cat', label: 'By type', render: (r) => <span className="text-muted text-[13px]">{r.rows.map((x: any) => `${x.category[0].toUpperCase()}${x.category.slice(1)} ${money(x.cost, x.currency)} (${x.volume})`).join(' · ')}</span> },
            { key: 'total', label: 'Total', align: 'right', render: (r) => <b className="text-ink">{money(r.rows.reduce((a: number, x: any) => a + Number(x.cost), 0), r.rows[0].currency)}</b> },
          ]} />
      )}
    </div>
  );
}

const TIER_NOTE = 'How many different people Meta lets this number message in 24 hours. It grows as your number is used well.';

/** The number's health, the Twilio balance and what was sent. */
function Usage() {
  // Twilio's answer is saved for a few minutes on the server; Refresh asks again.
  const [force, setForce] = useState(false);
  const { data, error, reload } = useApi(`/comms/whatsapp/status${force ? '?refresh=1' : ''}`);
  if (error) return <ErrorNote message={error} retry={reload} />;
  if (!data) return <Card title="WhatsApp usage"><Loading /></Card>;
  if (!data.connected) return null;
  const n = (v: number) => new Intl.NumberFormat('en-IN').format(Number(v ?? 0));
  return (
    <Card title="WhatsApp usage and credit" subtitle="Straight from your Twilio account" className="lg:col-span-2"
      action={<Button size="sm" onClick={() => (force ? reload() : setForce(true))}><RefreshCw /> Refresh</Button>}>
      {data.refused_count > 0 && (
        <div className="mb-4 flex items-start gap-2 bg-rose-soft text-rose rounded-lg p-3">
          <AlertCircle className="size-4 mt-0.5 shrink-0" />
          <span><b>Twilio refused {data.refused_count} message{data.refused_count === 1 ? '' : 's'} because the account is out of credit or suspended</b> (last on {fmtDateTime(data.refused_last_at)}). Check Twilio billing, then send them again from Ready to send.</span>
        </div>
      )}
      <dl className="grid grid-cols-2 lg:grid-cols-5 gap-4">
        <div><dt className="text-muted text-[13px]">Twilio balance</dt><dd className="text-ink font-medium tabular-nums">{data.balance == null ? '—' : `${data.currency ?? ''} ${Number(data.balance).toFixed(2)}`}</dd></div>
        <div><dt className="text-muted text-[13px]">Daily limit</dt><dd className="text-ink font-medium">{data.limit ? `${n(data.limit)} people` : data.tier ?? '—'}</dd><dd className="text-faint text-xs mt-0.5">{TIER_NOTE}</dd></div>
        <div><dt className="text-muted text-[13px]">Sent in the last 24 hours</dt><dd className="text-ink font-medium tabular-nums">{n(data.sent_24h)}{data.limit ? ` of ${n(data.limit)}` : ''}</dd></div>
        <div><dt className="text-muted text-[13px]">Sent this month</dt><dd className="text-ink font-medium tabular-nums">{n(data.sent_month)}</dd><dd className="text-faint text-xs mt-0.5">{n(data.sent_today)} today</dd></div>
        <div><dt className="text-muted text-[13px]">Number quality</dt><dd className="text-ink font-medium">{data.quality_rating ?? '—'}</dd></div>
      </dl>
      {data.error && <p className="text-amber text-[13px] mt-3">Could not reach Twilio just now{data.live_at ? ', so this is the last answer it gave' : ''}: {data.error}</p>}
      {data.live_at && !data.error && <p className="text-faint text-xs mt-3">Checked with Twilio at {fmtDateTime(data.live_at)}. Press Refresh to check again.</p>}
      <CostHistory />
      <div className="mt-4 pt-4 border-t border-line flex flex-wrap items-center gap-3">
        <p className="flex-1 min-w-60 text-muted text-[13px]">Messages stop when your Twilio balance runs out. If Twilio refuses messages for lack of credit, we warn you here and on the dashboard.</p>
        <Button href={data.billing_url} target="_blank" rel="noreferrer"><ExternalLink /> Add credit in Twilio</Button>
      </div>
    </Card>
  );
}

function Setup({ onChange }: { onChange: () => void }) {
  const { data, error, reload } = useApi('/comms/whatsapp');
  const [form, setForm] = useState(false);
  const [off, setOff] = useState(false);
  const [test, setTest] = useState(false);
  if (error) return <ErrorNote message={error} retry={reload} />;
  if (!data) return <Loading />;
  const done = () => { reload(); onChange(); };
  return (
    <div className="grid lg:grid-cols-2 gap-4 items-start">
      <Usage />
      <Card title="WhatsApp through Twilio" action={data.connected ? <Badge tone="green">Connected</Badge> : <Badge>Not connected</Badge>}>
        {data.connected ? (
          <>
            <dl className="grid grid-cols-2 gap-3 mb-4">
              <div><dt className="text-muted text-[13px]">Business name</dt><dd className="text-ink font-medium">{data.verified_name ?? '—'}</dd></div>
              <div><dt className="text-muted text-[13px]">WhatsApp number</dt><dd className="text-ink font-medium">{data.display_phone ?? '—'}</dd></div>
              <div><dt className="text-muted text-[13px]">Number quality</dt><dd className="text-ink font-medium">{data.quality_rating ?? '—'}</dd></div>
              <div><dt className="text-muted text-[13px]">Connected</dt><dd className="text-ink font-medium">{fmtDateTime(data.connected_at)}</dd></div>
            </dl>
            <div className="flex gap-2"><Button onClick={() => setForm(true)}>Update details</Button><Button variant="danger" onClick={() => setOff(true)}>Disconnect</Button></div>
          </>
        ) : (
          <>
            <p className="mb-4">Connect once to send approved templates to everyone automatically from your business number.</p>
            <Button variant="primary" onClick={() => setForm(true)}><Link2 /> Connect Twilio</Button>
          </>
        )}
      </Card>

      <Card title="What you need from Twilio" subtitle="From console.twilio.com">
        <ol className="list-decimal pl-4 space-y-2">
          <li>Create a Twilio account, upgrade it from trial and add credit. Twilio bills per message.</li>
          <li>Under Messaging → Senders → <b>WhatsApp senders</b>, register your business number. It cannot stay on the normal WhatsApp app. A number already used with Meta directly has to be moved to Twilio first.</li>
          <li>Copy the <b>Account SID</b> and <b>Auth Token</b> from the Twilio console home page.</li>
          <li>Optional: if you send through a <b>Messaging Service</b>, add the number to it and copy its SID.</li>
          <li>After connecting, open Templates here and press <b>Send for approval</b>. Templates approved with Meta directly need approval again through Twilio.</li>
        </ol>
      </Card>

      <Card className="lg:col-span-2" title="Try Twilio first" subtitle="Sends one message to your own phone. Works on a free Twilio trial. Members get nothing, and your details are not saved."
        action={<Button onClick={() => setTest(true)}><Send /> Send a test message</Button>}>
        <p className="text-muted text-[13px]">In Twilio, open Messaging → Try it out → <b>Send a WhatsApp message</b>. From your own WhatsApp, send the join code shown there to Twilio’s number. Then press Send a test message.</p>
      </Card>

      <Card className="lg:col-span-2" title="Delivery reports and STOP replies" subtitle="Needs the app on a public HTTPS address.">
        <div className="mb-2"><Copyable label="Webhook URL for incoming messages" value={data.webhook_url} /></div>
        <p className="text-muted text-[13px]">
          {data.reports_on ? 'Delivered and Read reports are on. ' : data.connected ? 'Delivered and Read reports are off, because Twilio was connected from a private address. Open the app on its public address and save the details again. ' : 'Delivered and Read reports turn on by themselves when you connect. '}
          To honour STOP replies, open your WhatsApp sender in Twilio and paste this address as the webhook for incoming messages, with method <b>HTTP POST</b>.
        </p>
      </Card>

      {form && <FormModal title="Connect Twilio" subtitle="We check these with Twilio before saving. Your token is stored encrypted." submitLabel="Check and connect" initial={{ account_sid: data.account_sid ?? '', from: data.from ?? '', service_sid: data.service_sid ?? '' }} onClose={() => setForm(false)}
        fields={[
          { name: 'account_sid', label: 'Account SID', required: true, full: true, placeholder: 'AC…', help: data.account_sid ? 'With a different account, every template has to be approved again.' : undefined },
          { name: 'auth_token', label: 'Auth Token', type: 'password', required: !data.connected, full: true, help: data.connected ? 'Leave blank to keep the saved token.' : undefined },
          { name: 'from', label: 'WhatsApp number, with country code', required: true, full: true, placeholder: '+919876543210' },
          { name: 'service_sid', label: 'Messaging Service SID (optional)', full: true, placeholder: 'MG…' },
        ]}
        onSubmit={async (v) => { await api('/comms/whatsapp', { method: 'PUT', body: v }); toast('Twilio connected'); done(); }} />}
      {test && <FormModal title="Send a test message" subtitle="Goes to one phone only. Nothing here is saved." submitLabel="Send test" initial={{ account_sid: data.account_sid ?? '', from: '+14155238886' }} onClose={() => setTest(false)}
        fields={[
          { name: 'account_sid', label: 'Account SID', required: true, full: true, placeholder: 'AC…' },
          { name: 'auth_token', label: 'Auth Token', type: 'password', required: true, full: true },
          { name: 'to', label: 'Your WhatsApp number, with country code', required: true, full: true, placeholder: '+919876543210', help: 'This phone must have sent the join code first.' },
          { name: 'from', label: 'Twilio number to send from', required: true, full: true, help: 'Twilio’s free test number. Change it if Twilio shows you a different one.' },
        ]}
        onSubmit={async (v) => { const r = await api('/comms/whatsapp/test', { body: v }); toast(['delivered', 'read'].includes(r.status) ? 'Test message delivered' : 'Twilio accepted the message. Check your phone.'); }} />}
      {off && <Confirm danger title="Disconnect Twilio?" text="Automatic sending stops. Your templates stay here." confirmLabel="Disconnect" onClose={() => setOff(false)} onConfirm={async () => { await api('/comms/whatsapp', { method: 'DELETE' }); toast('Disconnected'); done(); }} />}
    </div>
  );
}

function Inner() {
  const { data, error, reload } = useApi('/comms/overview');
  const auth = useApi('/auth/state');
  const sp = useSearchParams();
  const [tab, setTab] = useState(sp.get('tab') === 'setup' ? 'setup' : 'queue');
  if (error) return <ErrorNote message={error} retry={reload} />;
  if (!data || !auth.data) return <Loading />;
  const d = { ...data, gym_name: auth.data.gym_name };
  const setup = () => setTab('setup');
  return (
    <>
      <PageHeader title="Messages" help="Send holiday notices and offers in bulk, and clear the reminders prepared for you each day.">
        <Button variant="primary" onClick={() => setTab('compose')}><Send /> New message</Button>
      </PageHeader>
      <Tabs value={tab} onChange={setTab} tabs={[{ key: 'queue', label: 'Ready to send', count: data.queue.length }, { key: 'compose', label: 'New message' }, { key: 'templates', label: 'Templates', count: data.templates.length }, { key: 'campaigns', label: 'Bulk sends' }, { key: 'history', label: 'Sent' }, { key: 'setup', label: 'WhatsApp setup' }]} />
      {tab === 'queue' && <Queue d={d} reload={reload} />}
      {tab === 'compose' && <Compose d={d} openSetup={setup} onDone={(c) => { reload(); setTab(c ? 'campaigns' : 'queue'); }} />}
      {tab === 'templates' && <Templates d={d} reload={reload} openSetup={setup} />}
      {tab === 'campaigns' && <Campaigns />}
      {tab === 'history' && <History />}
      {tab === 'setup' && <Setup onChange={reload} />}
    </>
  );
}

export default function MessagesPage() {
  return <Suspense fallback={<Loading />}><Inner /></Suspense>;
}

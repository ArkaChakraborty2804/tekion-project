'use client';
/**
 * Knowledge base manager: the documents Garage chat answers from (owner-manual excerpts, maintenance schedules,
 * service bulletins, dealer FAQs). Each is split into passages tagged by make / model / year and embedded for search.
 * Adding or editing a document re-indexes it; archiving removes it from answers immediately.
 */
import { Archive, BookOpen, Plus, Save } from 'lucide-react';
import { useState } from 'react';
import { useStaff, useLoad } from './context';
import { btn, Card, CardHeader, cx, DataTable, input, Loading, PageTitle, Pill, textarea, type Tone } from '../ui/kit';

interface Doc {
  id: string; title: string; source_type: string; make: string | null; model: string | null; year_from: number | null; year_to: number | null;
  status: string; version: number; updated_at: string; chunks: number; embedded: number;
}

const TYPE_TONE: Record<string, Tone> = { manual: 'blue', schedule: 'emerald', bulletin: 'amber', recall: 'rose', faq: 'violet', policy: 'slate' };
const TYPES = ['manual', 'schedule', 'bulletin', 'recall', 'faq', 'policy'];

export default function Knowledge() {
  const { api, me, toast, refresh } = useStaff();
  const { data, error } = useLoad(() => api<{ items: Doc[] }>('/api/knowledge'));
  const [form, setForm] = useState({ title: '', sourceType: 'faq', make: '', model: '', yearFrom: '', yearTo: '', body: '' });
  const [open, setOpen] = useState(false);
  const canEdit = me.can.includes('rules_edit');
  if (!data) return <Loading error={error} />;
  const active = data.items.filter((d) => d.status === 'active');
  const passages = active.reduce((a, d) => a + d.chunks, 0);
  const embedded = active.reduce((a, d) => a + d.embedded, 0);

  const save = async () => {
    try {
      await api('/api/knowledge', { method: 'POST', body: {
        title: form.title, sourceType: form.sourceType, body: form.body, make: form.make || null, model: form.model || null,
        yearFrom: form.yearFrom ? Number(form.yearFrom) : null, yearTo: form.yearTo ? Number(form.yearTo) : null,
      } });
      toast('Document saved; it is being indexed for Garage chat.');
      setForm({ title: '', sourceType: 'faq', make: '', model: '', yearFrom: '', yearTo: '', body: '' });
      setOpen(false);
      refresh();
    } catch (e) { toast((e as Error).message, true); }
  };
  const archive = async (d: Doc) => {
    try { await api(`/api/knowledge/${d.id}`, { method: 'DELETE' }); toast(`Archived "${d.title}"`); refresh(); } catch (e) { toast((e as Error).message, true); }
  };

  return (
    <div className="space-y-5">
      <PageTitle title="Knowledge base" subtitle="Garage chat answers only from these documents and this vehicle's own records, and shows the customer its sources. Passages are tagged by make, model and year, so a Camry owner never gets a Honda answer."
        right={canEdit ? <button type="button" className={btn.primary} onClick={() => setOpen((o) => !o)}><Plus className="w-3.5 h-3.5" aria-hidden="true" /> Add document</button> : null} />
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Card className="p-5"><p className="text-xs text-slate-500 dark:text-slate-400">Active documents</p><p className="mt-2 text-2xl font-bold font-display tabular-nums text-slate-900 dark:text-white">{active.length}</p></Card>
        <Card className="p-5"><p className="text-xs text-slate-500 dark:text-slate-400">Searchable passages</p><p className="mt-2 text-2xl font-bold font-display tabular-nums text-slate-900 dark:text-white">{passages}</p></Card>
        <Card className="p-5"><p className="text-xs text-slate-500 dark:text-slate-400">Embedded for semantic search</p><p className="mt-2 text-2xl font-bold font-display tabular-nums text-slate-900 dark:text-white">{embedded}<span className="text-sm text-slate-400"> / {passages}</span></p>
          <p className="text-[11px] text-slate-400 mt-1">Without embeddings, full-text search is used.</p></Card>
      </div>

      {open ? (
        <Card className="p-5">
          <CardHeader title="New document" subtitle="Blank make = applies to every vehicle (dealer FAQs, policies)." />
          <div className="mt-4 grid gap-3 md:grid-cols-6">
            <input className={cx(input, 'md:col-span-3')} placeholder="Title, e.g. Dealer FAQ: weekend hours" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
            <select className={input} value={form.sourceType} onChange={(e) => setForm({ ...form, sourceType: e.target.value })} aria-label="Type">
              {TYPES.map((t) => <option key={t}>{t}</option>)}
            </select>
            <input className={input} placeholder="Make (optional)" value={form.make} onChange={(e) => setForm({ ...form, make: e.target.value })} />
            <input className={input} placeholder="Model (optional)" value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} />
            <input className={input} placeholder="Year from" inputMode="numeric" value={form.yearFrom} onChange={(e) => setForm({ ...form, yearFrom: e.target.value.replace(/\D/g, '') })} />
            <input className={input} placeholder="Year to" inputMode="numeric" value={form.yearTo} onChange={(e) => setForm({ ...form, yearTo: e.target.value.replace(/\D/g, '') })} />
          </div>
          <textarea className={cx(textarea, 'mt-3 h-40')} placeholder="Document text. Separate topics with a blank line; each becomes a searchable passage." value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} />
          <div className="mt-3 flex justify-end"><button type="button" className={btn.primary} disabled={!form.title || !form.body} onClick={save}><Save className="w-3.5 h-3.5" aria-hidden="true" /> Save and index</button></div>
        </Card>
      ) : null}

      <Card>
        <div className="p-5 pb-3"><CardHeader title="Documents" subtitle="Synthetic demo content, not OEM documents." /></div>
        <DataTable head={['Document', 'Type', 'Applies to', 'Passages', 'Updated', '']} align={['left', 'left', 'left', 'right', 'left', 'right']}
          rows={data.items.map((d) => [
            <span key="t" className={cx('flex items-center gap-2 font-semibold text-slate-900 dark:text-white', d.status !== 'active' && 'opacity-50 line-through')}><BookOpen className="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden="true" />{d.title}</span>,
            <Pill key="y" tone={TYPE_TONE[d.source_type] ?? 'slate'}>{d.source_type}</Pill>,
            d.make ? `${d.make}${d.model ? ` ${d.model}` : ''}${d.year_from || d.year_to ? ` · ${d.year_from ?? '…'}-${d.year_to ?? 'now'}` : ''}` : <span key="a" className="text-slate-400">All vehicles</span>,
            <span key="p" className="font-mono-tabular">{d.embedded}/{d.chunks}</span>,
            `v${d.version} · ${d.updated_at.slice(0, 10)}`,
            canEdit && d.status === 'active' ? <button key="x" type="button" className={btn.ghost} onClick={() => void archive(d)}><Archive className="w-3.5 h-3.5" aria-hidden="true" /> Archive</button> : null,
          ])} />
      </Card>
    </div>
  );
}

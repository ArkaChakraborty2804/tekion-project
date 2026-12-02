'use client';
/** Email unsubscribe confirmation (footer link). Mail clients' one-click unsubscribe posts to the API directly. */
import { CheckCircle2, MailX } from 'lucide-react';
import { useState } from 'react';
import { Card, Logo, btn } from '../ui/kit';

export default function Unsubscribe({ token }: { token: string }) {
  const [state, setState] = useState<'ask' | 'busy' | 'done' | 'error'>('ask');
  const [error, setError] = useState('');
  const confirm = async () => {
    setState('busy');
    const res = await fetch(`/api/unsubscribe/${encodeURIComponent(token)}`, { method: 'POST' }).catch(() => null);
    if (res?.ok) { setState('done'); return; }
    setError((await res?.json().catch(() => null))?.error ?? 'Something went wrong. Please try again.');
    setState('error');
  };
  return (
    <main className="min-h-screen flex items-center justify-center p-6">
      <Card className="w-full max-w-md p-8 space-y-5">
        <div className="flex items-center gap-3"><Logo size={32} /><span className="text-sm font-semibold text-slate-900 dark:text-white">Email preferences</span></div>
        {state === 'done' ? (
          <div className="space-y-2">
            <p className="flex items-center gap-2 text-lg font-semibold text-slate-900 dark:text-white"><CheckCircle2 className="w-5 h-5 text-emerald-500" />You&apos;re unsubscribed</p>
            <p className="text-sm text-slate-600 dark:text-slate-300">We will stop sending service reminders and offers. Safety recall notices about your vehicle will still reach you, because they are about your safety.</p>
          </div>
        ) : (
          <div className="space-y-4">
            <p className="flex items-center gap-2 text-lg font-semibold text-slate-900 dark:text-white"><MailX className="w-5 h-5 text-slate-400" />Unsubscribe from dealer emails?</p>
            <p className="text-sm text-slate-600 dark:text-slate-300">You will no longer receive service reminders or offers. Safety recall notices will continue.</p>
            {state === 'error' ? <p role="alert" className="text-sm text-rose-600">{error}</p> : null}
            <button type="button" className={btn.primary} disabled={state === 'busy'} onClick={confirm}>{state === 'busy' ? 'Unsubscribing…' : 'Unsubscribe'}</button>
          </div>
        )}
      </Card>
    </main>
  );
}

/** Shown on every page in the public demo mode: there is no login and all data is synthetic. */
export default function DemoBanner() {
  return (
    <div role="note" className="w-full bg-[#00C3B4] text-[#0A0C10] text-[11px] font-semibold text-center px-3 py-1.5">
      Public demo · synthetic data only · no login · please do not enter real personal information ·{' '}
      <a href="/?start" className="underline underline-offset-2">Switch dealer / customer</a>
    </div>
  );
}

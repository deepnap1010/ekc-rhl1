// client/src/components/ShortIdleSettings.tsx
// Admin Settings → Alerts & Downtime: the short-idle rule. On the sections it
// is switched on for, a pause shorter than the threshold counts as running.
//
// Why it exists: a pipe cutter pauses every time the operator lifts the cut
// pipe off the bed. Sampled every couple of minutes, each of those lands as
// idle — 292 of them in one day across the four cutters, 7h 43m, averaging
// under a minute and a half. None of it is downtime. A real break reads as
// STOPPED, because the operator switches the machine off before walking away.
//
// Two things this page has to be honest about, because both surprise people:
//   · it is all-or-nothing. Six minutes idle is SIX minutes of idle, not one
//     minute of idle and five of running.
//   · it only applies from the moment it is saved. The rule runs where spans
//     are written, so nothing already recorded changes — a report run twice
//     either side of this save still agrees with itself.
import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Hourglass, Check } from 'lucide-react';
import { configApi, machineApi } from '../api/endpoints';
import { useAppConfig } from '../hooks/useAppConfig';
import { groupOf } from '../lib/machineOrder';
import { useAuthStore } from '../store/auth';
import { toast } from '../store/toast';
import type { ShortIdleConfig } from '../types/api';

/** The stem the SERVER files a code under: punctuation and case dropped,
 *  trailing number stripped. Must stay identical to utils/shortIdle's
 *  familyStem — a section ticked here that the sweep cannot match would look
 *  switched on and do nothing. */
const stemOf = (ref: string): string =>
  String(ref || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/\d+$/, '');

export default function ShortIdleSettings(): JSX.Element {
  const qc = useQueryClient();
  const can = useAuthStore((s) => s.can);
  const canEdit = can('settings', 'update');
  const { shortIdle, readOnly } = useAppConfig();

  const [draft, setDraft] = useState<ShortIdleConfig | null>(null);
  const [saving, setSaving] = useState(false);

  const { data: machines } = useQuery({
    queryKey: ['machines', 'list'],
    queryFn: () => machineApi.list({ limit: 200 }).then((r) => r.data),
    staleTime: 60_000,
  });

  // One row per Dashboard card. A card can hold more than one stem — ISB01 and
  // INTERNALSHOTBLASTING03 are one line spelled two ways — so ticking it has to
  // send BOTH, or half the line would keep counting its short pauses as idle.
  const sections = useMemo(() => {
    const by = new Map<string, { label: string; stems: string[]; count: number }>();
    for (const m of machines || []) {
      const ref = String(m.code || m.machineId || '');
      if (!ref) continue;
      const g = groupOf({ code: ref });
      const hit = by.get(g.key) || { label: g.label, stems: [], count: 0 };
      const stem = stemOf(ref);
      if (stem && !hit.stems.includes(stem)) hit.stems.push(stem);
      hit.count += 1;
      by.set(g.key, hit);
    }
    return [...by.values()].sort((a, b) => a.label.localeCompare(b.label));
  }, [machines]);

  useEffect(() => { if (!draft && shortIdle) setDraft({ ...shortIdle, families: [...shortIdle.families] }); }, [draft, shortIdle]);
  if (!draft) return <div className="card p-4 text-sm text-steel">Loading short-idle rule…</div>;

  const dirty = JSON.stringify(draft) !== JSON.stringify(shortIdle);
  const dis = !canEdit || readOnly;
  const on = (s: { stems: string[] }): boolean => s.stems.some((x) => draft.families.includes(x));
  const toggle = (s: { stems: string[] }): void => setDraft((d) => {
    if (!d) return d;
    const next = on(s)
      ? d.families.filter((x) => !s.stems.includes(x))
      : [...d.families, ...s.stems.filter((x) => !d.families.includes(x))];
    return { ...d, families: next };
  });

  const liveOn = draft.minutes > 0 && draft.families.length > 0;

  const save = async (): Promise<void> => {
    setSaving(true);
    try {
      await configApi.update({ shortIdle: draft });
      await qc.invalidateQueries({ queryKey: ['app-config'] });
      setDraft(null);   // re-seed from the server's normalized copy
      toast.success('Short-idle rule saved — it applies from now on');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="card p-5">
      <div className="flex items-start justify-between gap-3 mb-1">
        <div className="flex items-center gap-2.5">
          <span className="w-8 h-8 rounded-lg bg-accent/10 flex items-center justify-center shrink-0">
            <Hourglass size={16} className="text-accent" />
          </span>
          <div className="min-w-0">
            <h3 className="font-semibold text-primary text-sm">Short pauses count as running</h3>
            <p className="text-xs text-steel">
              On the sections below, a pause shorter than the threshold is production, not downtime —
              the operator is mid-cycle. A real break reads as <span className="text-primary">stopped</span>,
              because the machine gets switched off first.
            </p>
          </div>
        </div>
        {dirty && (
          <button onClick={save} disabled={dis || saving}
            className="shrink-0 inline-flex items-center gap-1.5 bg-accent text-white text-xs font-semibold px-3 py-1.5 rounded-lg disabled:opacity-50">
            <Check size={13} /> {saving ? 'Saving…' : 'Save'}
          </button>
        )}
      </div>

      <div className="mt-4 flex items-center gap-2 flex-wrap">
        <span className="label">Count as running when under</span>
        <input type="number" min={0} max={60} disabled={dis} value={draft.minutes}
          onChange={(e) => setDraft({ ...draft, minutes: Math.max(0, Math.min(60, Math.round(Number(e.target.value) || 0))) })}
          className="w-20 border border-line rounded-lg px-2.5 py-1.5 text-sm bg-base text-primary disabled:opacity-50" />
        <span className="label">minutes</span>
        {[5, 6].map((n) => (
          <button key={n} disabled={dis} onClick={() => setDraft({ ...draft, minutes: n })}
            className={`pill ${draft.minutes === n ? 'bg-accent/10 text-accent' : 'bg-base text-steel hover:text-primary'} disabled:opacity-50`}>
            {n} min
          </button>
        ))}
        <span className="pill bg-base text-steel">0 = off</span>
      </div>

      <p className="text-[11px] text-steel mt-2">
        All or nothing, per pause. Under the threshold the whole pause is running; at or over it the
        <span className="text-primary"> whole pause is idle</span> — six minutes idle is six minutes of
        idle, not one minute plus five of running.
      </p>

      <div className="label mt-4 mb-1.5">Sections it applies to</div>
      <div className="flex flex-wrap gap-1.5">
        {sections.map((s) => (
          <button key={s.label} disabled={dis} onClick={() => toggle(s)}
            title={`${s.stems.join(', ')} · ${s.count} machine${s.count === 1 ? '' : 's'}`}
            className={`pill ${on(s) ? 'bg-accent/10 text-accent' : 'bg-base text-steel hover:text-primary'} disabled:opacity-50`}>
            {on(s) && <Check size={11} />}
            {s.label}
            <span className="text-steel/60">{s.count}</span>
          </button>
        ))}
        {!sections.length && <span className="text-xs text-steel">No machines to list yet.</span>}
      </div>

      {/* A stored section whose machines are not on this fleet would otherwise
          be invisible here and still active on the server. */}
      {draft.families.filter((f) => !sections.some((s) => s.stems.includes(f))).length > 0 && (
        <p className="text-[11px] text-steel mt-2">
          Also switched on for {draft.families.filter((f) => !sections.some((s) => s.stems.includes(f))).join(', ')} —
          no machine on this fleet matches, so it does nothing today.
        </p>
      )}

      <p className="text-[11px] text-steel mt-3 pt-3 border-t border-line">
        {liveOn
          ? 'Applies from the moment you save. Figures already recorded keep the numbers they had, so a report you ran yesterday still reads the same.'
          : 'Off everywhere. Every pause is counted as idle, however short — the way it has always worked.'}
        {' '}The downtime-reason popup is unaffected: it already waits for its own
        {' '}longer threshold, which a short pause never reaches.
      </p>
    </div>
  );
}

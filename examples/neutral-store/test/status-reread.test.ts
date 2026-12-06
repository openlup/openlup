// The payment-status page's status reads as one state machine, proven with fake timers and fake event targets: every
// cell of its states × events table, the gap after completion, the read budget, the limit, the visibility guard of the
// one entry, the router's disposal hook, and the wiring that leaves the payment-status page no read-start of its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createStatusReread, pendingAttemptReadBudgetMs, pendingAttemptRereadGapMs, pendingAttemptRereadLimit,
  type StatusReadKind, type StatusReading, type StatusRereadBudget, type StatusRereadState,
} from '../client/status-reread.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const flush = async () => { for (let index = 0; index < 50; index += 1) await Promise.resolve(); };
const gap = pendingAttemptRereadGapMs;

function fakeClock() {
  let now = 0, next = 1;
  const due = new Map<number, { at: number; callback: () => void }>();
  const cleared: unknown[] = [];
  const timers = {
    setTimeout(callback: () => void, ms: number) { const id = next++; due.set(id, { at: now + ms, callback }); return id; },
    clearTimeout(handle: unknown) { cleared.push(handle); due.delete(handle as number); },
    now: () => now,
  };
  /** Runs every timer due within `ms`, in order, letting each read's promises settle. */
  async function advance(ms: number) {
    const end = now + ms;
    for (;;) {
      await flush();
      const first = [...due.entries()].filter(([, entry]) => entry.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!first) break;
      due.delete(first[0]);
      now = first[1].at;
      first[1].callback();
    }
    now = end;
    await flush();
  }
  /** Resolves after `ms` on the fake clock. */
  const after = (ms: number) => new Promise<void>(resolve => { timers.setTimeout(resolve, ms); });
  return { timers, advance, after, pending: () => due.size, cleared, at: () => now };
}

type Listener = (event: { type: string }) => void;
function fakeTarget() {
  const listeners = new Map<string, Set<Listener>>();
  return {
    addEventListener(type: string, listener: Listener) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type)!.add(listener); },
    removeEventListener(type: string, listener: Listener) { listeners.get(type)?.delete(listener); },
    fire(type: string, properties: Record<string, unknown> = {}) { for (const listener of [...listeners.get(type) ?? []]) listener({ type, ...properties }); },
    count: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
  };
}

const pending = (attempt = 'A'): StatusReading => ({ kind: 'pending', attempt });
const final: StatusReading = { kind: 'final' };
const refused: StatusReading = { kind: 'refused' };
const noAnswer: StatusReading = { kind: 'no_answer' };

/** Reads any fake machine began while another of its reads was in flight. */
let overlapping = 0;

/**
 * The machine over a fake read. Without `auto` each read waits for `answer`; with it, each read answers by itself after
 * `takes` ms on the fake clock.
 */
function machine(options: { hidden?: boolean; auto?: (index: number, kind: StatusReadKind) => StatusReading; takes?: number } = {}) {
  const clock = fakeClock();
  const document = Object.assign(fakeTarget(), { visibilityState: options.hidden ? 'hidden' : 'visible' });
  const window = fakeTarget();
  // `inFlight` and `visibility`: the reads in flight, this one included, and the document's visibility when it began.
  const reads: Array<{ kind: StatusReadKind; budget: StatusRereadBudget; at: number; inFlight: number; visibility: string; ended?: number; answer(reading: StatusReading): Promise<void> }> = [];
  let inFlight = 0, maxInFlight = 0;
  const reread = createStatusReread({
    read: ({ kind, budget }) => new Promise<StatusReading>(resolve => {
      const index = reads.length;
      inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
      if (inFlight > 1) overlapping += 1;
      const entry = { kind, budget, at: clock.at(), inFlight, visibility: document.visibilityState, answer: async (reading: StatusReading) => {
        if (entry.ended !== undefined) return;
        entry.ended = clock.at(); inFlight -= 1; resolve(reading); await flush(); } } as (typeof reads)[number];
      reads.push(entry);
      if (options.auto) void (async () => { if (options.takes) await clock.after(options.takes); await entry.answer(options.auto!(index, kind)); })();
    }),
    gapMs: gap, budgetMs: pendingAttemptReadBudgetMs, limit: pendingAttemptRereadLimit,
    timers: clock.timers, events: { document, window },
  });
  const setVisibility = async (state: 'hidden' | 'visible') => { document.visibilityState = state; document.fire('visibilitychange'); await flush(); };
  return {
    clock, document, window, reread, reads, maxInFlight: () => maxInFlight,
    last: () => reads[reads.length - 1]!,
    hide: () => setVisibility('hidden'), show: () => setVisibility('visible'),
    /** A page restored from the back-forward cache: `pageshow` arrives first, with the document's visibility unchanged. */
    pageshow: async () => { window.fire('pageshow', { persisted: true }); await flush(); },
    /** The page entering the back-forward cache: hidden, then `pagehide`. */
    leave: async () => { await setVisibility('hidden'); window.fire('pagehide', { persisted: true }); await flush(); },
    /** Answers the newest read and lets the machine settle. */
    answer: (reading: StatusReading) => reads[reads.length - 1]!.answer(reading),
  };
}
type Machine = ReturnType<typeof machine>;

/** Runs `count` loop readings that each answer `reading`. */
async function loopReadings(run: Machine, count: number, reading: StatusReading) {
  for (let index = 0; index < count; index += 1) {
    const before = run.reads.length;
    await run.clock.advance(gap);
    assert.equal(run.reads.length, before + 1, 'one loop reading per gap');
    assert.equal(run.last().kind, 'loop');
    await run.answer(reading);
  }
}

test('the shipped timing: a 4 s gap after completion, a 3 s read budget and 60 readings', () => {
  assert.equal(pendingAttemptRereadGapMs, 4_000);
  assert.equal(pendingAttemptReadBudgetMs, 3_000);
  assert.equal(pendingAttemptRereadLimit, 60);
  // A settlement is shown within a read in flight, the gap and the read that sees it: the anchor wait is 10 s.
  assert.ok(pendingAttemptReadBudgetMs + pendingAttemptRereadGapMs + pendingAttemptReadBudgetMs <= 10_000);
  // The gap leaves a proof harness its 3 s quiet window, and a read fits in it.
  assert.ok(pendingAttemptRereadGapMs > 3_000);
  assert.ok(pendingAttemptReadBudgetMs <= 3_000);
});

test('the next reading starts exactly one gap after the previous read finished, never two in flight', async () => {
  const run = machine({ auto: () => pending(), takes: 2_500 });
  run.reread.start();
  await run.clock.advance(2_500);
  assert.deepEqual(run.reads.map(read => [read.kind, read.at, read.ended]), [['initial', 0, 2_500]]);
  await run.clock.advance(3_999);
  assert.equal(run.reads.length, 1, 'a fixed period would have read again');
  await run.clock.advance(1);
  assert.equal(run.reads[1]!.at, 6_500);
  await run.clock.advance(60_000);
  for (let index = 1; index < run.reads.length; index += 1) assert.equal(run.reads[index]!.at - run.reads[index - 1]!.ended!, gap);
  assert.equal(run.maxInFlight(), 1);
});

test('every read has one budget: each request takes what remains once, and none starts after it is spent', async () => {
  const clock = fakeClock();
  const events = { document: Object.assign(fakeTarget(), { visibilityState: 'visible' }), window: fakeTarget() };
  const requests: Array<{ kind: StatusReadKind; at: number; timeoutMs: number }> = [];
  const reads: Array<{ kind: StatusReadKind; at: number }> = [];
  const reread = createStatusReread({
    async read({ kind, budget }) {
      reads.push({ kind, at: clock.at() });
      // Four sequential requests, as the page's status inspection makes; each one hangs until its own timeout.
      for (let index = 0; index < 4; index += 1) {
        const timeoutMs = budget.remaining();
        if (timeoutMs === null) return noAnswer;
        assert.ok(timeoutMs > 0, 'an explicit positive timeout');
        requests.push({ kind, at: clock.at(), timeoutMs });
        await clock.after(timeoutMs);
      }
      return pending();
    },
    gapMs: gap, budgetMs: pendingAttemptReadBudgetMs, limit: pendingAttemptRereadLimit, timers: clock.timers, events,
  });
  reread.start();
  await clock.advance(3_000);
  assert.deepEqual(requests, [{ kind: 'initial', at: 0, timeoutMs: 3_000 }], 'the first load has the same budget');
  await clock.advance(gap - 1);
  assert.equal(reads.length, 1);
  await clock.advance(1 + 3_000);
  assert.deepEqual(requests.slice(1), [{ kind: 'loop', at: 7_000, timeoutMs: 3_000 }]);
  assert.deepEqual(reads.map(read => read.at), [0, 7_000]);
  // A clock that crosses the deadline between two reads of the budget never yields a request without a timeout.
  let now = 0;
  const budgets: StatusRereadBudget[] = [];
  const stepping = createStatusReread({
    read: async ({ budget }) => { budgets.push(budget); return new Promise<StatusReading>(() => undefined); },
    gapMs: gap, budgetMs: pendingAttemptReadBudgetMs, limit: pendingAttemptRereadLimit,
    timers: { ...clock.timers, now: () => (now += 1_500) }, events: { document: Object.assign(fakeTarget(), { visibilityState: 'visible' }), window: fakeTarget() },
  });
  stepping.start();
  assert.equal(budgets[0]!.remaining(), 1_500);
  assert.equal(budgets[0]!.remaining(), null);
});

test('a read with no answer counts toward the limit and the loop continues to exactly 60 readings', async () => {
  const run = machine({ auto: index => index === 0 ? pending() : noAnswer });
  run.reread.start();
  await run.clock.advance(gap * 3);
  assert.equal(run.reads.length, 4, 'treating no answer as final stops here');
  assert.equal(run.reread.state, 'waiting');
  await run.clock.advance(gap * 100);
  assert.equal(run.reads.filter(read => read.kind === 'loop').length, 60);
  assert.equal(run.reread.state, 'stopped(limit)');
  assert.equal(run.clock.pending(), 0);
});

test('stop: limit. An always-pending attempt gives exactly 60 loop readings, then none', async () => {
  const run = machine({ auto: () => pending() });
  run.reread.start();
  await run.clock.advance(gap * 59);
  assert.equal(run.reads.filter(read => read.kind === 'loop').length, 59);
  await run.clock.advance(gap);
  assert.equal(run.reads.filter(read => read.kind === 'loop').length, 60);
  assert.equal(run.reread.state, 'stopped(limit)');
  await run.clock.advance(gap * 10);
  assert.equal(run.reads.length, 61);
});

test('dispose clears the timer synchronously and removes every listener', async () => {
  const run = machine();
  run.reread.start();
  await run.answer(pending());
  assert.equal(run.clock.pending(), 1);
  const cleared = run.clock.cleared.length;
  run.reread.dispose();
  assert.equal(run.clock.cleared.length, cleared + 1, 'clearTimeout is called synchronously');
  assert.equal(run.clock.pending(), 0);
  assert.equal(run.document.count() + run.window.count(), 0);
});

test('a return read cut short by a second hide is owed: the next show reads once the cut read settled, and the loop resumes', async () => {
  const run = machine();
  run.reread.start();
  await run.answer(pending());
  await run.hide();
  await run.show();
  assert.equal(run.last().kind, 'return');
  const cut = run.last();
  await run.hide();
  assert.equal(cut.budget.current(), false);
  await run.show();
  assert.equal(run.reread.state, 'reading');
  assert.equal(run.reads.length, 2, 'the owed read waits while the cut read is in flight');
  await cut.answer(pending());
  assert.equal(run.reads.length, 3, 'the second show reads once, after the cut read settled');
  assert.equal(run.last().kind, 'return');
  assert.equal(run.maxInFlight(), 1);
  await run.answer(pending());
  assert.equal(run.reread.state, 'waiting');
});

test('a transport that ignores abort still never has two reads in flight', async () => {
  // Each read answers 5,000 ms after it began, past its budget, and never looks at `current()`.
  const run = machine({ auto: () => pending(), takes: 5_000 });
  run.reread.start();
  await run.clock.advance(1_000); await run.hide();
  await run.clock.advance(500); await run.show();
  assert.equal(run.reads.length, 1, 'the return read waits while the cut read is in flight');
  await run.clock.advance(3_500);
  assert.equal(run.reads.length, 2, 'the return read starts when the cut read settled');
  assert.deepEqual([run.reads[1]!.kind, run.reads[1]!.at], ['return', 5_000]);
  // A new attempt during a read: the gap ends while the cut read is still in flight.
  run.reread.recreated('B');
  await run.clock.advance(gap);
  assert.equal(run.reads.length, 2, 'the loop reading waits while the cut read is in flight');
  await run.clock.advance(1_000);
  assert.deepEqual([run.reads.length, run.last().kind, run.last().at], [3, 'loop', 10_000]);
  assert.equal(run.maxInFlight(), 1);
});

test('random sequences of events never start a second read, a read while hidden or a read after a stop', async () => {
  const seed = 20_261_130;
  let state = seed;
  // mulberry32: a fixed seed gives the same sequences on every run.
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
  const kinds = ['start', 'hide', 'show', 'pageshow', 'pending A', 'pending B', 'final', 'read-failed', 'refusal',
    'action', 'dispose', 'recreated', 'tick'] as const;
  const sequences = 500, length = 40;
  for (let sequence = 0; sequence < sequences; sequence += 1) {
    const run = machine();
    const events: string[] = [];
    const violations: string[] = [];
    let disposed = false, stopped = false, checked = 0;
    const check = () => {
      for (; checked < run.reads.length; checked += 1) {
        const read = run.reads[checked]!;
        if (read.inFlight > 1) violations.push(`read ${checked} began with ${read.inFlight - 1} other read(s) in flight`);
        if (read.visibility === 'hidden') violations.push(`read ${checked} began while hidden`);
        if (disposed) violations.push(`read ${checked} began after dispose`);
        else if (stopped) violations.push(`read ${checked} began after ${run.reread.state} with no action or new attempt`);
      }
      if (run.reread.state === 'stopped(disposed)') disposed = true;
      else if (run.reread.state.startsWith('stopped(')) stopped = true;
    };
    for (let step = 0; step < length && violations.length === 0; step += 1) {
      const kind = kinds[Math.floor(random() * kinds.length)]!;
      const open = run.reads.find(read => read.ended === undefined);
      const answer = (reading: StatusReading) => open ? open.answer(reading) : flush();
      events.push(kind);
      if (kind === 'start') run.reread.start();
      else if (kind === 'hide') await run.hide();
      else if (kind === 'show') await run.show();
      else if (kind === 'pageshow') { if (run.document.visibilityState !== 'hidden') await run.leave(); await run.pageshow(); }
      else if (kind === 'pending A') await answer(pending('A'));
      else if (kind === 'pending B') await answer(pending('B'));
      else if (kind === 'final') await answer(final);
      else if (kind === 'read-failed') await answer(noAnswer);
      else if (kind === 'refusal') await answer(refused);
      else if (kind === 'action') { stopped = false; run.reread.action(); }
      else if (kind === 'dispose') run.reread.dispose();
      else if (kind === 'recreated') { stopped = false; run.reread.recreated(random() < 0.5 ? 'A' : 'B'); }
      else await run.clock.advance(Math.floor(random() * 2 * gap));
      await flush();
      check();
    }
    if (violations.length > 0) {
      const message = `seed ${seed}, sequence ${sequence}: ${events.join(' → ')}: ${violations[0]}`;
      console.error(message);
      assert.fail(message);
    }
  }
});

test('the one entry starts no read while the document is hidden, whatever asks for it: the read stays owed', async () => {
  // The document turns hidden with no event the machine saw; the gap timer, an action and an action after a read each
  // reach the entry.
  const loop = machine(); loop.reread.start(); await loop.answer(pending());
  loop.document.visibilityState = 'hidden';
  await loop.clock.advance(gap);
  assert.equal(loop.reads.length, 1, 'the gap reads nothing while hidden');
  assert.equal(loop.reread.state, 'hidden'); assert.equal(loop.clock.pending(), 0);
  await loop.show(); assert.equal(loop.reads.length, 2); assert.equal(loop.last().kind, 'return');

  const stopped = machine({ auto: () => pending() }); stopped.reread.start();
  await stopped.clock.advance(gap * pendingAttemptRereadLimit);
  assert.equal(stopped.reread.state, 'stopped(limit)');
  const before = stopped.reads.length;
  stopped.document.visibilityState = 'hidden';
  stopped.reread.action();
  assert.equal(stopped.reads.length, before, 'an action reads nothing while hidden');
  assert.equal(stopped.reread.state, 'hidden');
  await stopped.show(); assert.equal(stopped.reads.length, before + 1); assert.equal(stopped.last().kind, 'return');
  await stopped.clock.advance(1);
  assert.equal(stopped.reread.state, 'stopped(limit)', 'the owed read for the same attempt keeps the limit stop');

  const again = machine(); again.reread.start(); again.reread.action();
  again.document.visibilityState = 'hidden';
  await again.answer(pending());
  assert.equal(again.reads.length, 1, 'the action owed after a read in flight waits for the page to be visible');
  assert.equal(again.reread.state, 'hidden');
  await again.show(); assert.equal(again.reads.length, 2); assert.equal(again.last().kind, 'return');
});

test('a read whose first request answered and a later request was refused ends in stopped(refused)', async () => {
  // As the payment-status inspection reads: the order read answers, then the payment read is definitely refused.
  for (const kind of ['initial', 'action', 'loop'] as const) {
    const clock = fakeClock();
    const requests: string[] = [];
    let reads = 0;
    const reread = createStatusReread({
      async read({ kind: readKind, budget }) {
        reads += 1;
        if (budget.remaining() === null) return noAnswer;
        requests.push(`${readKind}: order read answered`);
        if (readKind !== kind) return pending();
        if (budget.remaining() === null || !budget.current()) return noAnswer;
        requests.push(`${readKind}: payment read refused`);
        return refused;
      },
      gapMs: gap, budgetMs: pendingAttemptReadBudgetMs, limit: pendingAttemptRereadLimit, timers: clock.timers,
      events: { document: Object.assign(fakeTarget(), { visibilityState: 'visible' }), window: fakeTarget() },
    });
    reread.start();
    await clock.advance(0);
    if (kind === 'action') { reread.action(); await clock.advance(0); }
    if (kind === 'loop') await clock.advance(gap);
    assert.equal(reread.state, 'stopped(refused)', `${kind}: the refusal stops the loop`);
    assert.equal(clock.pending(), 0, `${kind}: no timer left`);
    assert.deepEqual(requests.slice(-2), [`${kind}: order read answered`, `${kind}: payment read refused`]);
    const before = reads;
    await clock.advance(gap * 3);
    assert.equal(reads, before, `${kind}: no further read`);
  }
});

// Every cell of the states × events table. A row is a state, and for `reading`, `waiting`, `stopped(disposed)` and
// `hidden` also whether a read cut short is still in flight (`+cut`): it counts as in flight until it settles. Each cell
// reaches its row, fires its event, and checks the next state, the reads begun, the reads in flight and the timers left.
// `gap` outside `waiting` cannot occur: every check below of a state other than `waiting` also proves that no timer is
// left. A read's answer cannot occur in a row with no read in flight.
type Row = StatusRereadState | 'reading+cut' | 'waiting+cut' | 'stopped(disposed)+cut' | 'hidden+cut';
type Cell = { state: Row; event: string; run(): Promise<void> };
const cells: Cell[] = [];
const cell = (state: Row, event: string, run: () => Promise<void>) => { cells.push({ state, event, run }); };
const readEvents = [['read-done', pending()], ['read-failed', noAnswer], ['refusal', refused]] as const;

/** Reaches a row. In each `+cut` row the cut read is the first read, still unanswered. */
async function reach(state: Row | 'hidden(nothing owed)'): Promise<Machine> {
  const run = machine();
  if (state === 'idle') return run;
  run.reread.start();
  if (state === 'reading') return run;
  if (state === 'reading+cut') { run.reread.action(); return run; }
  if (state === 'waiting+cut') { run.reread.recreated('A'); return run; }
  if (state === 'stopped(disposed)+cut') { run.reread.dispose(); return run; }
  if (state === 'hidden+cut') { await run.hide(); return run; }
  await run.answer(pending());
  if (state === 'waiting') return run;
  if (state === 'stopped(disposed)') { run.reread.dispose(); return run; }
  if (state === 'hidden') { await run.hide(); return run; }
  if (state === 'stopped(terminal)' || state === 'hidden(nothing owed)') await loopReadings(run, 1, final);
  if (state === 'stopped(refused)') await loopReadings(run, 1, refused);
  if (state === 'stopped(limit)') await loopReadings(run, pendingAttemptRereadLimit, pending());
  if (state === 'hidden(nothing owed)') await run.hide();
  return run;
}
/** `inFlight`: the reads begun and not yet settled, the current one or one cut short. */
const expect = (run: Machine, state: StatusRereadState, reads: number, label: string, inFlight = state === 'reading' ? 1 : 0) => {
  assert.equal(run.reread.state, state, `${label}: state`);
  assert.equal(run.reads.length, reads, `${label}: reads begun`);
  assert.equal(run.reads.filter(read => read.ended === undefined).length, inFlight, `${label}: reads in flight`);
  assert.equal(run.clock.pending(), state === 'waiting' ? 1 : 0, `${label}: timers left`);
  assert.ok(run.maxInFlight() <= 1, `${label}: at most one read in flight, saw ${run.maxInFlight()}`);
};
const stops = ['stopped(terminal)', 'stopped(limit)', 'stopped(refused)'] as const;
const readsTo = (state: string) => state === 'stopped(limit)' ? 1 + pendingAttemptRereadLimit
  : state === 'stopped(terminal)' || state === 'stopped(refused)' ? 2 : 1;

// idle
cell('idle', 'start', async () => {
  const run = await reach('idle'); run.reread.start(); expect(run, 'reading', 1, 'shown'); assert.equal(run.last().kind, 'initial');
  const hidden = machine({ hidden: true }); hidden.reread.start(); expect(hidden, 'hidden', 0, 'opened hidden');
  await hidden.show(); expect(hidden, 'reading', 1, 'shown later'); assert.equal(hidden.last().kind, 'return');
});
cell('idle', 'action', async () => { const run = await reach('idle'); run.reread.action(); expect(run, 'idle', 0, 'action'); });
cell('idle', 'hide', async () => {
  const run = await reach('idle'); await run.hide(); expect(run, 'idle', 0, 'hide');
  run.reread.start(); expect(run, 'hidden', 0, 'start reads the visibility');
});
cell('idle', 'show', async () => { const run = await reach('idle'); await run.show(); expect(run, 'idle', 0, 'show'); });
cell('idle', 'pageshow', async () => { const run = await reach('idle'); await run.pageshow(); expect(run, 'idle', 0, 'pageshow'); });
cell('idle', 'dispose', async () => {
  const run = await reach('idle'); run.reread.dispose(); expect(run, 'stopped(disposed)', 0, 'dispose');
  run.reread.start(); expect(run, 'stopped(disposed)', 0, 'never reads');
});
cell('idle', 'recreated', async () => { const run = await reach('idle'); run.reread.recreated('B'); expect(run, 'idle', 0, 'recreated'); });

// reading: the current read in flight.
cell('reading', 'start', async () => { const run = await reach('reading'); run.reread.start(); expect(run, 'reading', 1, 'start'); });
cell('reading', 'action', async () => {
  const run = await reach('reading'); const first = run.last();
  run.reread.action(); expect(run, 'reading', 1, 'the read is cut short and stays in flight'); assert.equal(first.budget.current(), false);
  await first.answer(pending()); expect(run, 'reading', 2, 'the action reads when it settled'); assert.equal(run.last().kind, 'action');
});
cell('reading', 'read-done', async () => {
  const entry = await reach('reading'); await entry.answer(pending()); expect(entry, 'waiting', 1, 'entry pending');
  await loopReadings(entry, 1, pending()); expect(entry, 'waiting', 2, 'loop pending');
  const done = await reach('reading'); await done.answer(final); expect(done, 'stopped(terminal)', 1, 'final');
  const limited = await reach('stopped(limit)'); limited.reread.action(); await limited.answer(pending('A'));
  expect(limited, 'stopped(limit)', readsTo('stopped(limit)') + 1, 'an action read for the same attempt keeps the limit stop');
  limited.reread.action(); await limited.answer(pending('B'));
  expect(limited, 'waiting', readsTo('stopped(limit)') + 2, 'a different attempt begins a loop');
  const refusedStop = await reach('stopped(refused)'); refusedStop.reread.action(); await refusedStop.answer(pending('A'));
  expect(refusedStop, 'stopped(refused)', 3, 'an action read for the same attempt keeps the refusal stop');
});
cell('reading', 'read-failed', async () => {
  const entry = await reach('reading'); await entry.answer(noAnswer); expect(entry, 'waiting', 1, 'entry no answer');
  await loopReadings(entry, 1, noAnswer); expect(entry, 'waiting', 2, 'loop no answer');
  const limited = await reach('stopped(limit)'); limited.reread.action(); await limited.answer(noAnswer);
  expect(limited, 'stopped(limit)', readsTo('stopped(limit)') + 1, 'no answer keeps a sticky stop');
});
cell('reading', 'refusal', async () => {
  const entry = await reach('reading'); await entry.answer(refused); expect(entry, 'stopped(refused)', 1, 'entry refusal');
  const loop = await reach('waiting'); await loopReadings(loop, 1, refused); expect(loop, 'stopped(refused)', 2, 'loop refusal');
});
cell('reading', 'hide', async () => {
  const run = await reach('reading'); const cut = run.last();
  await run.hide(); expect(run, 'hidden', 1, 'hide', 1); assert.equal(cut.budget.current(), false);
  await cut.answer(pending()); expect(run, 'hidden', 1, 'the cut read is stale');
  await run.show(); expect(run, 'reading', 2, 'owed'); assert.equal(run.last().kind, 'return');
});
cell('reading', 'show', async () => { const run = await reach('reading'); await run.show(); expect(run, 'reading', 1, 'show'); });
cell('reading', 'pageshow', async () => { const run = await reach('reading'); await run.pageshow(); expect(run, 'reading', 1, 'pageshow'); });
cell('reading', 'dispose', async () => {
  const run = await reach('reading'); const cut = run.last();
  run.reread.dispose(); expect(run, 'stopped(disposed)', 1, 'dispose', 1); assert.equal(cut.budget.current(), false);
  await cut.answer(pending()); expect(run, 'stopped(disposed)', 1, 'stale');
});
cell('reading', 'recreated', async () => {
  const run = await reach('reading'); const cut = run.last();
  run.reread.recreated('B'); expect(run, 'waiting', 1, 'recreated', 1); assert.equal(cut.budget.current(), false);
  await cut.answer(final); expect(run, 'waiting', 1, 'stale');
});

// reading+cut: a read cut short is still in flight, and the read owed behind it waits for it to settle.
for (const event of ['start', 'show', 'pageshow'] as const) {
  cell('reading+cut', event, async () => {
    const run = await reach('reading+cut');
    if (event === 'start') run.reread.start(); else if (event === 'show') await run.show(); else await run.pageshow();
    expect(run, 'reading', 1, `${event} is ignored`);
    await run.reads[0]!.answer(pending()); expect(run, 'reading', 2, 'one owed read'); assert.equal(run.last().kind, 'action');
  });
}
cell('reading+cut', 'action', async () => {
  const run = await reach('waiting+cut'); await run.clock.advance(gap); expect(run, 'reading', 1, 'a loop reading waits');
  run.reread.action(); expect(run, 'reading', 1, 'still one read in flight');
  await run.reads[0]!.answer(pending()); expect(run, 'reading', 2, 'one read, for the action'); assert.equal(run.last().kind, 'action');
});
for (const [event, reading] of readEvents) {
  cell('reading+cut', event, async () => {
    const run = await reach('reading+cut'); await run.reads[0]!.answer(reading);
    expect(run, 'reading', 2, `the owed read starts after a stale ${event}`); assert.equal(run.last().kind, 'action');
    const hidden = await reach('reading+cut'); hidden.document.visibilityState = 'hidden'; await hidden.reads[0]!.answer(reading);
    expect(hidden, 'hidden', 1, 'hidden by then: the read stays owed');
    await hidden.show(); expect(hidden, 'reading', 2, 'shown'); assert.equal(hidden.last().kind, 'return');
  });
}
cell('reading+cut', 'hide', async () => {
  const run = await reach('reading+cut'); await run.hide(); expect(run, 'hidden', 1, 'hide', 1);
  await run.show(); expect(run, 'reading', 1, 'shown: the return read waits for the cut read');
  await run.reads[0]!.answer(pending()); expect(run, 'reading', 2, 'the return read'); assert.equal(run.last().kind, 'return');
});
cell('reading+cut', 'dispose', async () => {
  const run = await reach('reading+cut'); run.reread.dispose(); expect(run, 'stopped(disposed)', 1, 'dispose', 1);
  await run.reads[0]!.answer(pending()); expect(run, 'stopped(disposed)', 1, 'no read after dispose');
});
cell('reading+cut', 'recreated', async () => {
  const run = await reach('reading+cut'); run.reread.recreated('B'); expect(run, 'waiting', 1, 'recreated', 1);
  await run.reads[0]!.answer(pending()); expect(run, 'waiting', 1, 'the owed action read was dropped');
  await run.clock.advance(gap); expect(run, 'reading', 2, 'gap'); assert.equal(run.last().kind, 'loop');
});

// waiting+cut: the gap timer is set while a read cut short is still in flight.
for (const event of ['start', 'show', 'pageshow'] as const) {
  cell('waiting+cut', event, async () => {
    const run = await reach('waiting+cut');
    if (event === 'start') run.reread.start(); else if (event === 'show') await run.show(); else await run.pageshow();
    expect(run, 'waiting', 1, `${event} is ignored`, 1);
  });
}
cell('waiting+cut', 'action', async () => {
  const run = await reach('waiting+cut'); run.reread.action(); expect(run, 'reading', 1, 'the action read waits');
  await run.reads[0]!.answer(pending()); expect(run, 'reading', 2, 'it starts when the cut read settled'); assert.equal(run.last().kind, 'action');
});
for (const [event, reading] of readEvents) {
  cell('waiting+cut', event, async () => {
    const run = await reach('waiting+cut'); await run.reads[0]!.answer(reading);
    expect(run, 'waiting', 1, `a stale ${event} keeps the timer`);
    await run.clock.advance(gap); expect(run, 'reading', 2, 'gap'); assert.equal(run.last().kind, 'loop');
  });
}
cell('waiting+cut', 'hide', async () => {
  const run = await reach('waiting+cut'); await run.hide(); expect(run, 'hidden', 1, 'hide', 1);
  await run.show(); expect(run, 'reading', 1, 'shown: the return read waits');
  await run.reads[0]!.answer(pending()); expect(run, 'reading', 2, 'the return read'); assert.equal(run.last().kind, 'return');
});
cell('waiting+cut', 'dispose', async () => {
  const run = await reach('waiting+cut'); run.reread.dispose(); expect(run, 'stopped(disposed)', 1, 'dispose', 1);
  await run.reads[0]!.answer(pending()); await run.clock.advance(gap * 2); expect(run, 'stopped(disposed)', 1, 'no read after dispose');
});
cell('waiting+cut', 'recreated', async () => {
  const run = await reach('waiting+cut'); await run.clock.advance(gap / 2);
  run.reread.recreated('B'); expect(run, 'waiting', 1, 'recreated', 1);
  await run.clock.advance(gap - 1); expect(run, 'waiting', 1, 'the timer was reset', 1);
  await run.clock.advance(1); expect(run, 'reading', 1, 'the loop reading waits for the cut read');
  await run.reads[0]!.answer(pending()); expect(run, 'reading', 2, 'loop'); assert.equal(run.last().kind, 'loop');
});
cell('waiting+cut', 'gap', async () => {
  const run = await reach('waiting+cut'); await run.clock.advance(gap); expect(run, 'reading', 1, 'the loop reading waits');
  await run.reads[0]!.answer(pending()); expect(run, 'reading', 2, 'it starts when the cut read settled'); assert.equal(run.last().kind, 'loop');
  const hidden = await reach('waiting+cut'); hidden.document.visibilityState = 'hidden'; await hidden.clock.advance(gap);
  expect(hidden, 'hidden', 1, 'the gap while hidden: owed', 1);
});

// stopped(disposed)+cut: nothing reads again, and the cut read's answer is stale.
for (const event of ['start', 'action', 'hide', 'show', 'pageshow', 'dispose', 'recreated'] as const) {
  cell('stopped(disposed)+cut', event, async () => {
    const run = await reach('stopped(disposed)+cut');
    if (event === 'start') run.reread.start(); else if (event === 'action') run.reread.action();
    else if (event === 'hide') await run.hide(); else if (event === 'show') await run.show();
    else if (event === 'pageshow') await run.pageshow(); else if (event === 'dispose') run.reread.dispose();
    else run.reread.recreated('B');
    expect(run, 'stopped(disposed)', 1, event, 1);
  });
}
for (const [event, reading] of readEvents) {
  cell('stopped(disposed)+cut', event, async () => {
    const run = await reach('stopped(disposed)+cut'); await run.reads[0]!.answer(reading);
    await run.clock.advance(gap * 2); expect(run, 'stopped(disposed)', 1, `stale ${event}`);
  });
}

// hidden+cut: hidden with a read owed while the read the hide cut short is still in flight.
cell('hidden+cut', 'start', async () => { const run = await reach('hidden+cut'); run.reread.start(); expect(run, 'hidden', 1, 'start', 1); });
cell('hidden+cut', 'action', async () => {
  const run = await reach('hidden+cut'); run.reread.action(); expect(run, 'hidden', 1, 'owed', 1);
  await run.show(); expect(run, 'reading', 1, 'shown: waits');
  await run.reads[0]!.answer(pending()); expect(run, 'reading', 2, 'read once'); assert.equal(run.last().kind, 'return');
});
for (const [event, reading] of readEvents) {
  cell('hidden+cut', event, async () => {
    const run = await reach('hidden+cut'); await run.reads[0]!.answer(reading); expect(run, 'hidden', 1, `stale ${event}`);
    await run.show(); expect(run, 'reading', 2, 'owed'); assert.equal(run.last().kind, 'return');
  });
}
cell('hidden+cut', 'hide', async () => {
  const run = await reach('hidden+cut'); run.window.fire('pagehide'); await flush(); expect(run, 'hidden', 1, 'hide', 1);
});
// The finding's order: start, hide, show with the first read still in flight.
cell('hidden+cut', 'show', async () => {
  const run = await reach('hidden+cut'); await run.show(); expect(run, 'reading', 1, 'the return read waits for the cut read');
  await run.show(); expect(run, 'reading', 1, 'a second show starts nothing');
  await run.reads[0]!.answer(pending()); expect(run, 'reading', 2, 'the return read'); assert.equal(run.last().kind, 'return');
});
cell('hidden+cut', 'pageshow', async () => {
  const run = await reach('hidden+cut'); await run.leave(); await run.pageshow(); expect(run, 'hidden', 1, 'pageshow while hidden', 1);
  await run.show(); expect(run, 'reading', 1, 'visible: waits for the cut read');
});
cell('hidden+cut', 'dispose', async () => {
  const run = await reach('hidden+cut'); run.reread.dispose(); expect(run, 'stopped(disposed)', 1, 'dispose', 1);
  await run.reads[0]!.answer(pending()); await run.show(); expect(run, 'stopped(disposed)', 1, 'never reads');
});
cell('hidden+cut', 'recreated', async () => {
  const run = await reach('hidden+cut'); run.reread.recreated('B'); expect(run, 'hidden', 1, 'owed', 1);
  await run.reads[0]!.answer(pending()); await run.show(); expect(run, 'reading', 2, 'read once'); assert.equal(run.last().kind, 'return');
});

// waiting, the three stops, disposed and hidden, each with no read in flight.
for (const state of ['waiting', ...stops, 'stopped(disposed)', 'hidden'] as const) {
  cell(state, 'start', async () => { const run = await reach(state); const before = run.reads.length; run.reread.start(); expect(run, state, before, 'start'); });
  if (state === 'hidden') continue;
  cell(state, 'show', async () => { const run = await reach(state); const before = run.reads.length; await run.show(); expect(run, state, before, 'show'); });
  cell(state, 'pageshow', async () => { const run = await reach(state); const before = run.reads.length; await run.pageshow(); expect(run, state, before, 'pageshow'); });
}
// `show` is the document becoming visible: the one signal that ends `hidden`.
cell('hidden', 'show', async () => {
  const owed = await reach('hidden'); await owed.show();
  expect(owed, 'reading', 2, 'owed'); assert.equal(owed.last().kind, 'return');
  const paused = await reach('hidden(nothing owed)'); await paused.show(); expect(paused, 'stopped(terminal)', 2, 'nothing owed');
  for (const state of ['stopped(limit)', 'stopped(refused)'] as const) {
    const run = await reach(state); await run.hide(); await run.show(); expect(run, state, readsTo(state), `after ${state}: nothing owed`);
  }
});
// `pageshow` while the document is still hidden, as a page restored from the back-forward cache receives it before the
// document becomes visible: nothing is read until it is visible.
cell('hidden', 'pageshow', async () => {
  const owed = await reach('waiting'); await owed.leave(); await owed.pageshow();
  expect(owed, 'hidden', 1, 'pageshow while hidden reads nothing');
  await owed.show(); expect(owed, 'reading', 2, 'the owed read on becoming visible'); assert.equal(owed.last().kind, 'return');
  for (const state of ['stopped(limit)', 'stopped(refused)'] as const) {
    const run = await reach(state); await run.leave(); await run.pageshow();
    expect(run, 'hidden', readsTo(state), `after ${state}: pageshow while hidden`);
    await run.show(); expect(run, state, readsTo(state), `after ${state}: nothing owed when visible`);
  }
});
cell('waiting', 'action', async () => { const run = await reach('waiting'); run.reread.action(); expect(run, 'reading', 2, 'action'); assert.equal(run.last().kind, 'action'); });
cell('waiting', 'hide', async () => {
  const run = await reach('waiting'); await run.hide(); expect(run, 'hidden', 1, 'hide');
  await run.show(); expect(run, 'reading', 2, 'owed'); assert.equal(run.last().kind, 'return');
});
cell('waiting', 'dispose', async () => { const run = await reach('waiting'); run.reread.dispose(); expect(run, 'stopped(disposed)', 1, 'dispose'); });
cell('waiting', 'recreated', async () => {
  const run = await reach('waiting'); await run.clock.advance(gap / 2);
  run.reread.recreated('B'); expect(run, 'waiting', 1, 'recreated');
  await run.clock.advance(gap - 1); assert.equal(run.reads.length, 1, 'the timer was reset');
  await run.clock.advance(1); assert.equal(run.last().kind, 'loop');
});
cell('waiting', 'gap', async () => {
  const run = await reach('waiting'); await run.clock.advance(gap); expect(run, 'reading', 2, 'gap'); assert.equal(run.last().kind, 'loop');
});
for (const state of stops) {
  cell(state, 'action', async () => {
    const run = await reach(state); run.reread.action(); expect(run, 'reading', readsTo(state) + 1, 'action'); assert.equal(run.last().kind, 'action');
  });
  cell(state, 'hide', async () => {
    const run = await reach(state); await run.hide(); expect(run, 'hidden', readsTo(state), 'hide');
    await run.show(); expect(run, state, readsTo(state), 'nothing owed');
  });
  cell(state, 'dispose', async () => { const run = await reach(state); run.reread.dispose(); expect(run, 'stopped(disposed)', readsTo(state), 'dispose'); });
  cell(state, 'recreated', async () => {
    const run = await reach(state); run.reread.recreated('A'); expect(run, 'waiting', readsTo(state), 'recreated');
    await loopReadings(run, 1, pending('A')); expect(run, 'waiting', readsTo(state) + 1, 'a fresh loop, sticky cleared');
  });
}
for (const event of ['action', 'hide', 'dispose', 'recreated'] as const) {
  cell('stopped(disposed)', event, async () => {
    const run = await reach('stopped(disposed)');
    if (event === 'action') run.reread.action(); else if (event === 'hide') await run.hide();
    else if (event === 'dispose') run.reread.dispose(); else run.reread.recreated('B');
    expect(run, 'stopped(disposed)', 1, event);
  });
}
cell('hidden', 'action', async () => {
  const run = await reach('hidden(nothing owed)'); run.reread.action(); expect(run, 'hidden', 2, 'owed');
  await run.show(); expect(run, 'reading', 3, 'read once'); assert.equal(run.last().kind, 'return');
});
cell('hidden', 'hide', async () => { const run = await reach('hidden'); run.window.fire('pagehide'); await flush(); expect(run, 'hidden', 1, 'hide'); });
cell('hidden', 'dispose', async () => {
  const run = await reach('hidden'); run.reread.dispose(); expect(run, 'stopped(disposed)', 1, 'dispose');
  await run.show(); expect(run, 'stopped(disposed)', 1, 'never reads');
});
cell('hidden', 'recreated', async () => {
  const run = await reach('stopped(limit)'); await run.hide(); run.reread.recreated('A');
  expect(run, 'hidden', readsTo('stopped(limit)'), 'owed');
  await run.show(); assert.equal(run.last().kind, 'return');
  await run.answer(pending('A')); expect(run, 'waiting', readsTo('stopped(limit)') + 1, 'sticky cleared');
});

test('every cell of the transition table', async t => {
  const events = ['start', 'action', 'read-done', 'read-failed', 'refusal', 'hide', 'show', 'pageshow', 'dispose', 'recreated', 'gap'];
  const states = ['idle', 'reading', 'reading+cut', 'waiting', 'waiting+cut', ...stops, 'stopped(disposed)',
    'stopped(disposed)+cut', 'hidden', 'hidden+cut'];
  // The cells that cannot occur: no timer outside `waiting`, and no read's answer in a row with no read in flight.
  const idle = ['idle', 'waiting', ...stops, 'stopped(disposed)', 'hidden'];
  const impossible = new Set([
    ...states.filter(state => !state.startsWith('waiting')).map(state => `${state}/gap`),
    ...idle.flatMap(state => ['read-done', 'read-failed', 'refusal'].map(event => `${state}/${event}`)),
  ]);
  const covered = new Set(cells.map(entry => `${entry.state}/${entry.event}`));
  assert.equal(covered.size, cells.length, 'each cell once');
  for (const state of states) for (const event of events) {
    const name = `${state}/${event}`;
    assert.ok(covered.has(name) !== impossible.has(name), `${name}: witnessed or impossible, not both`);
  }
  assert.equal(states.length * events.length, 132);
  assert.equal(covered.size, 101);
  assert.equal(impossible.size, 31);
  for (const entry of cells) {
    await t.test(`${entry.state} × ${entry.event}`, async () => {
      const before = overlapping;
      await entry.run();
      assert.equal(overlapping, before, 'a read began while another was in flight');
    });
  }
});

// The wiring: the router runs the outgoing page's disposers before it replaces the content, and the payment-status
// page has no read-start of its own.
test('client routing disposes the outgoing page before it replaces the content', async () => {
  const main = await readFile(join(root, 'client/main.ts'), 'utf8');
  const render = main.slice(main.indexOf('function render('), main.indexOf('\n  }\n', main.indexOf('function render(')));
  const disposed = render.indexOf('for (const dispose of disposers.splice(0)) dispose();');
  assert.ok(disposed >= 0, 'render runs and clears the disposers');
  const replaced = render.indexOf('root!.replaceChildren(');
  const built = render.indexOf('pages[route.key](context)');
  assert.ok(disposed < built && built < replaced, 'the disposers run before the next page is built and the content replaced');
  assert.match(render, /onDispose: callback => \{ disposers\.push\(callback\); \}/);
  const context = await readFile(join(root, 'client/context.ts'), 'utf8');
  assert.match(context, /onDispose: \(callback: \(\) => void\) => void;/);
});

test('the payment-status page starts every status read through the machine, each request with the remaining budget', async () => {
  const pageSource = await readFile(join(root, 'client/pages/checkout-completion-page.ts'), 'utf8');
  const view = pageSource.slice(pageSource.indexOf('export function completionPage'));
  // The page disposes its flow, which disposes the machine; the page itself never reads.
  assert.match(view, /context\.onDispose\(\(\) => \{ flow\.dispose\(\); dropCard\(\); \}\);/);
  assert.doesNotMatch(view, /\b(?:act|actWithNewKey)\(|\binspect\(/);
  const source = await readFile(join(root, 'shared/checkout-flow.ts'), 'utf8');
  const page = source.slice(source.indexOf('// Completion: authoritative reads and payment actions.'));
  const dispose = page.slice(page.indexOf('    dispose() {'), page.indexOf('    async updateReview('));
  assert.match(dispose, /reread\.dispose\(\);/);
  // The inspection is called only by the machine, and the first load is the machine's start.
  assert.deepEqual(page.match(/\binspect\(/g), ['inspect('], 'only the machine calls the inspection');
  assert.match(page, /read: \(\{ kind, budget \}\) => inspect\(kind, budget\),/);
  assert.equal(page.match(/reread\.start\(\);/g)?.length, 1);
  assert.doesNotMatch(page, /void inspect|\binspectOnce\b/);
  // One status request site; it reads the budget once and never passes no timeout.
  const inspect = page.slice(page.indexOf('const inspect = async'), page.indexOf('const reread:'));
  assert.deepEqual(inspect.match(/\b(?:act|actWithNewKey|options\.transport)\(/g), ['actWithNewKey(']);
  assert.match(inspect, /const timeoutMs = reading\.remaining\(\);\s*if \(timeoutMs === null\) return null;\s*const result = await actWithNewKey\(operation, input, timeoutMs\);/);
  // The inspection returns before any request when the machine invalidated the read.
  assert.ok(inspect.indexOf('if (!reading.current() || disposed) return noAnswer;') < inspect.indexOf("ask({ operation: 'checkout."));
  // A loop reading of a shown pending attempt ends at a definite refusal of the payment read, before any view of it;
  // elsewhere the refusal keeps the payment form.
  const paymentRead = inspect.slice(inspect.indexOf("const execution = await ask({ operation: 'checkout.payment'"));
  const stop = 'if (!execution.ok && loop && shownAttempt !== null) return refuseRead(execution.code);';
  assert.ok(paymentRead.length > 0 && paymentRead.indexOf(stop) > 0 && paymentRead.indexOf(stop) < paymentRead.indexOf('renderExecution('),
    'a loop reading returns the refusal before any view of the payment read');
  assert.equal(paymentRead.match(/return refuseRead\(/g)?.length, 1, 'no other refusal of the payment read');
  assert.match(paymentRead, /const value = execution\.ok && isRecord\(execution\.value\) \? execution\.value : null;/);
  // A new payment refused while an earlier attempt has no known outcome shows the wait and re-enters through the machine.
  const unresolved = page.slice(page.indexOf('if (!paymentOutcomePending.has(code)) return;'));
  assert.ok(unresolved.length > 0 && unresolved.indexOf('reread.action();') > 0
    && unresolved.indexOf('reread.action();') < unresolved.indexOf('},\n    });'), 'the outcome-pending refusal calls reread.action()');
});

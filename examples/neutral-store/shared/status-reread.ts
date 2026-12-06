/**
 * Every status read of the payment-status page, as one state machine. The page never starts a read itself: it calls
 * `start` for the first load, `action` when an action answered, `recreated` when a recovery payment answered with a new
 * pending attempt, and `dispose` when the router replaces it. The machine calls the page's `read`. It has no DOM access
 * of its own: the page passes the timer functions and the document and window event targets, so a test drives it with
 * fakes.
 *
 * One entry starts every read: only while the document is visible and the page not disposed, one at a time, each with
 * `budgetMs` in total. A read the machine cut short still counts as in flight until its promise settles, whatever the
 * transport did with it: a read asked for meanwhile waits, and starts when the cut read settled only if the document is
 * visible and no hide, dispose or new attempt dropped it by then. A read asked for while the document is hidden stays
 * owed, and only the document becoming visible starts it: a `pageshow` that arrives while it is still hidden, as a page
 * restored from the back-forward cache receives it, starts nothing. After a read that showed a pending attempt, or had
 * no host answer, the next loop reading starts `gapMs` after it finished. A final answer, a refusal, a dispose and
 * `limit` loop readings stop the loop; a hide pauses it, and showing the page again reads once when a read was cut short
 * or owed. A limit or refusal stop holds for the attempt it stopped
 * on: an action's read for that attempt starts no loop.
 */

/** What one read showed: a pending attempt (named by the page), anything final, a host refusal, or no host answer. */
export type StatusReading =
  | { readonly kind: 'pending'; readonly attempt: string }
  | { readonly kind: 'final' } | { readonly kind: 'refused' } | { readonly kind: 'no_answer' };
/** `loop`: a reading the gap timer started. `return`: the one read on showing the page again. */
export type StatusReadKind = 'initial' | 'action' | 'return' | 'loop';
export type StatusRereadStop = 'terminal' | 'limit' | 'refused' | 'disposed';
export type StatusRereadState = 'idle' | 'reading' | 'waiting' | 'hidden' | `stopped(${StatusRereadStop})`;

/** The next loop reading starts this long after the previous read finished: more than a proof harness's 3 s quiet window. */
export const pendingAttemptRereadGapMs = 4_000;
/** One read's total budget, the proof harness's quiet window: each request gets what remains of it, none after it is spent. */
export const pendingAttemptReadBudgetMs = 3_000;
/** A loop makes at most this many readings. */
export const pendingAttemptRereadLimit = 60;

export interface StatusRereadTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
}
type Listener = (event: { type: string }) => void;
interface Events { addEventListener(type: string, listener: Listener): void; removeEventListener(type: string, listener: Listener): void }
export interface StatusRereadEvents {
  document: Events & { readonly visibilityState: string };
  window: Events;
}

/** One read's budget: what remains of it for the next request (`null` once spent), and whether the read is current. */
export interface StatusRereadBudget {
  remaining(): number | null;
  current(): boolean;
}

export interface StatusRereadOptions {
  /** One read. Each request takes `remaining()` once as its timeout; none starts once `current()` is false. */
  read(request: { kind: StatusReadKind; budget: StatusRereadBudget }): Promise<StatusReading>;
  gapMs: number;
  budgetMs: number;
  limit: number;
  timers: StatusRereadTimers;
  events: StatusRereadEvents;
}

export interface StatusReread {
  /** The first load. */
  start(): void;
  /** An action answered: read once; the read in flight, if any, is cut short first. */
  action(): void;
  /** An action answered with a new pending attempt, already shown: the loop begins for it. */
  recreated(attempt: string): void;
  /** The page left: nothing is read again. */
  dispose(): void;
  readonly state: StatusRereadState;
}

const noAnswer: StatusReading = { kind: 'no_answer' };

export function createStatusReread(options: StatusRereadOptions): StatusReread {
  const { timers, events } = options;
  let state: StatusRereadState = 'idle';
  // While hidden: whether showing the page reads once, and otherwise the state the hide paused.
  let owed = false;
  let paused: StatusRereadState = 'idle';
  // The current read; any other read's answer is stale and ignored.
  let current = 0;
  // Reads whose promise has not settled, the current one or one cut short: never more than one.
  let outstanding = 0;
  // While `reading` with a cut read still in flight: the read owed once it settled.
  let queued: StatusReadKind | null = null;
  let count = 0;
  // The pending attempt last shown, and the attempt a limit or refusal stop holds for.
  let attempt: string | null = null;
  let sticky: { stop: 'limit' | 'refused'; attempt: string | null } | null = null;
  let timer: unknown = null;

  const clear = () => {
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
  };
  const invalidate = () => { current += 1; queued = null; };
  const stop = (reason: StatusRereadStop) => {
    clear();
    sticky = reason === 'limit' || reason === 'refused' ? { stop: reason, attempt } : null;
    state = `stopped(${reason})`;
  };
  const wait = (fresh: boolean) => {
    clear();
    if (fresh) count = 0;
    state = 'waiting';
    timer = timers.setTimeout(() => { timer = null; read('loop'); }, options.gapMs);
  };
  // The one entry: every read begins here, and only while the document is visible. Asked while it is hidden, the read
  // stays owed until the document becomes visible. Asked while a read is in flight, it cuts that read short and is owed
  // until that read settled.
  const read = (kind: StatusReadKind) => {
    clear();
    if (events.document.visibilityState === 'hidden') { invalidate(); owed = true; state = 'hidden'; return; }
    invalidate();
    state = 'reading';
    if (outstanding > 0) { queued = kind; return; }
    if (kind === 'loop') count += 1;
    outstanding += 1;
    const own = current;
    const deadline = timers.now() + options.budgetMs;
    const budget: StatusRereadBudget = {
      remaining: () => { const left = deadline - timers.now(); return left > 0 ? left : null; },
      current: () => own === current && state === 'reading',
    };
    let answer: Promise<StatusReading>;
    try { answer = options.read({ kind, budget }); } catch { answer = Promise.resolve(noAnswer); }
    void answer.catch(() => noAnswer).then(result => { outstanding -= 1; settle(own, kind, result); });
  };
  const settle = (own: number, kind: StatusReadKind, answer: StatusReading) => {
    if (own !== current) {
      // A cut read settled: the read owed behind it starts, unless a hide, a dispose or a new attempt dropped it.
      if (state === 'reading' && queued !== null) read(queued);
      return;
    }
    if (answer.kind === 'final') { attempt = null; stop('terminal'); return; }
    if (answer.kind === 'refused') { stop('refused'); return; }
    if (answer.kind === 'pending') attempt = answer.attempt;
    if (kind === 'loop') {
      if (count >= options.limit) stop('limit'); else wait(false);
      return;
    }
    // Any other read begins a loop with a fresh count, unless a sticky stop holds for what it saw.
    if (sticky && (answer.kind === 'no_answer' || sticky.attempt === attempt)) { state = `stopped(${sticky.stop})`; return; }
    sticky = null;
    wait(true);
  };

  const hide = () => {
    if (state === 'hidden' || state === 'idle' || state === 'stopped(disposed)') return;
    owed = state === 'reading' || state === 'waiting';
    paused = state;
    invalidate();
    clear();
    state = 'hidden';
  };
  const show = () => {
    if (state !== 'hidden') return;
    if (owed) { owed = false; read('return'); } else state = paused;
  };
  const onVisibility: Listener = () => {
    if (events.document.visibilityState === 'hidden') hide();
    else show();
  };
  // Only the document becoming visible ends `hidden`; `pageshow` is not listened to, since it can arrive while the
  // document is still hidden.
  const onPageHide: Listener = () => hide();
  events.document.addEventListener('visibilitychange', onVisibility);
  events.window.addEventListener('pagehide', onPageHide);

  return {
    start() {
      if (state !== 'idle') return;
      read('initial');
    },
    action() {
      if (state === 'hidden') owed = true;
      else if (state !== 'idle' && state !== 'stopped(disposed)') read('action');
    },
    recreated(next) {
      if (state === 'idle' || state === 'stopped(disposed)') return;
      attempt = next;
      sticky = null;
      if (state === 'hidden') { owed = true; return; }
      invalidate();
      wait(true);
    },
    dispose() {
      if (state === 'stopped(disposed)') return;
      events.document.removeEventListener('visibilitychange', onVisibility);
      events.window.removeEventListener('pagehide', onPageHide);
      invalidate();
      stop('disposed');
    },
    get state() { return state; },
  };
}

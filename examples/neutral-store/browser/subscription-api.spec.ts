import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test, expect, nativeSubscription } from './subscription-native-fixture.ts';

test('J-X1: swap through the starter routes preserves line ID and refuses a duplicate target',async ({ page,baseURL,composeProject }) => {
  const f = await nativeSubscription(page,baseURL,composeProject),catalog = await f.catalogue();
  const from = f.sub.lines[0]!,target = catalog.candidates.find(item => !f.sub.lines.some(line => line.variantId === item.variantId))!;
  await f.apply({ subscriptionId: f.id,action: 'swap_base_line',fromVariantId: from.variantId,toVariantId: target.variantId });
  expect((await f.read()).lines.find(line => line.variantId === target.variantId)!.lineId).toBe(from.lineId);
  const request = { subscriptionId: f.id,action: 'swap_base_line',fromVariantId: target.variantId,toVariantId: f.sub.lines[1]!.variantId };
  const quote = await f.accepted(request),before = (await f.read()).lines;
  const refused = await f.action('subscription.command',{ request: quote.request },quote.key);
  expect(refused.body.ok).toBe(false); expect(refused.body.code).toBe('subscription_edit_conflict_duplicate_line'); expect((await f.read()).lines).toEqual(before);
});
test('J-X2: add/change/remove extras preserve IDs and allow retired removal through starter routes',async ({ page,baseURL,composeProject }) => {
  const f = await nativeSubscription(page,baseURL,composeProject),variantId = f.uuid(String(f.rows('SELECT id FROM public.catalog_skus WHERE is_addon ORDER BY id LIMIT 1')[0]!.id));
  await f.apply({ subscriptionId: f.id,action: 'add_addon',variantId,qty: 2 });
  const before = (await f.read()).lines.find(line => line.isAddon)!;
  await f.apply({ subscriptionId: f.id,action: 'update_addon_quantity',variantId,qty: 4 });
  const updated = (await f.read()).lines.find(line => line.isAddon)!; expect(updated.lineId).toBe(before.lineId); expect(updated.qty).toBe(4);
  try { f.sql(`UPDATE public.catalog_skus SET status='archived' WHERE id='${variantId}'`);
    await f.apply({ subscriptionId: f.id,action: 'remove_addon',variantId }); expect((await f.read()).lines.some(line => line.isAddon)).toBe(false);
  } finally { f.sql(`UPDATE public.catalog_skus SET status='active' WHERE id='${variantId}'`); }
});
test('J-X3: base mix preserves its fixed total; changed total is refused by starter preview',async ({ page,baseURL,composeProject }) => {
  const f = await nativeSubscription(page,baseURL,composeProject),before = await f.classicRequest();
  const base = before.base.map((line,index) => ({ ...line,qty: line.qty+(index ? 1 : -1) }));
  await f.apply({ subscriptionId: f.id,action: 'update_base_mix',base });
  expect((await f.read()).lines.filter(line => !line.isAddon).map(line => [line.variantId,line.qty])).toEqual(base.map(line => [line.variantId,line.qty]));
  base[0]!.qty++;
  const refused = await f.action('subscription.preview',{ request: { subscriptionId: f.id,action: 'update_base_mix',base } });
  expect(refused.body.code).toBe('subscription_reprice_base_total_mismatch');
});
test('J-X4: plan-length and portion resize are named unconfigured starter limits',async ({ page,baseURL,composeProject }) => {
  const f = await nativeSubscription(page,baseURL,composeProject);
  for (const request of [{ subscriptionId: f.id,action: 'update_plan_length',planDays: 14 },{ subscriptionId: f.id,action: 'update_portion',portionMode: 'reduced' }]) {
    for (const operation of ['subscription.preview','subscription.command']) {
      const refused = await f.action(operation,{ request }); expect(refused.status).toBe(409); expect(refused.body.code).toBe('starter_subscription_resize_unconfigured');
    }
  }
});

test('J-X5: unsupported fresh classic cadence and forged variants refuse with zero durable writes',async ({ page,baseURL,composeProject }) => {
  const f = await nativeSubscription(page,baseURL,composeProject),request = await f.classicRequest();
  const snapshot = () => ({ subscription: f.rows(`SELECT cadence_days,template_version,next_cycle_at FROM public.subscriptions WHERE id='${f.id}'`),
    lines: f.rows(`SELECT * FROM public.subscription_lines WHERE subscription_id='${f.id}' ORDER BY id`),
    events: f.rows(`SELECT id FROM public.subscription_events WHERE subscription_id='${f.id}' ORDER BY id`),
    quotes: f.rows(`SELECT id FROM public.subscription_quote_previews WHERE subscription_id='${f.id}' ORDER BY id`),
    receipts: f.rows(`SELECT idempotency_key FROM public.subscription_command_receipts WHERE subscription_id='${f.id}' ORDER BY idempotency_key`) });
  const before = snapshot();
  for (const forged of [{ ...request,planDays: 35 },{ ...request,base: [{ ...request.base[0]!,variantId: '00000000-0000-4000-8000-000000000099' }] },
    { ...request,base: [{ ...request.base[0]!,qty: 100 }] }]) for (const phase of ['subscription.preview','subscription.command']) {
    const result = await f.action(phase,{ request: { ...forged,acceptedQuoteHash: 'a'.repeat(64) } });
    expect(result.body.ok).toBe(false);
    expect(snapshot()).toEqual(before);
  }
});

for (const mode of ['classic','sized'] as const) test(`owned ${mode} offer withdrawal preserves completed replay and refuses fresh full-result edits`,async ({ page,baseURL,composeProject }) => {
  const f = await nativeSubscription(page,baseURL,composeProject);
  let applied;
  if (mode === 'sized') applied = await f.optIn();
  else { const request = await f.classicRequest(); request.base[0]!.qty++; applied = await f.apply(request); }
  const request = mode === 'sized' ? await f.sizedRequest() : await f.classicRequest();
  if ('resizeLever' in request) {
    if (request.action !== 'resize_bundle' || request.resizeLever.kind !== 'subscription.sized.parcel') throw new Error('fixture');
    request.resizeLever.value.coreLines[0]!.qty++; request.compositionConstraint.value = 9;
  } else if ('base' in request) request.base[0]!.qty++;
  else throw new Error('fixture');
  const accepted = await f.accepted(request),before = await f.read();
  const unchangedSku = before.lines.filter(line => !line.isAddon)[1]!.sku!;
  const writes = () => f.rows(`SELECT
    (SELECT count(*) FROM public.subscription_events WHERE subscription_id='${f.id}') AS events,
    (SELECT count(*) FROM public.subscription_quote_previews WHERE subscription_id='${f.id}') AS quotes,
    (SELECT count(*) FROM public.subscription_command_receipts WHERE subscription_id='${f.id}') AS receipts`);
  const counts = writes();
  // Execute the actual starter binding with an owned configuration change on the same installed database.
  const code = `
    import { runtimeConnectionString } from './host/runtime-database.ts';
import assert from 'node:assert/strict';import pg from 'pg';
    import {selectConfiguration} from './owned/store.config.ts';import {subscriptionEditing} from './owned/subscription-editing.ts';
    import {composeSubscriptionEditors} from './host/subscription-editors.ts';
    const pool=new pg.Pool({connectionString:runtimeConnectionString()});
    try { const config=selectConfiguration(${JSON.stringify(f.config.id)}),offer=config.subscriptionOffers[${JSON.stringify(mode)}];
      offer.bySku=Object.fromEntries(Object.entries(offer.bySku).filter(([sku])=>sku!==${JSON.stringify(unchangedSku)}));
      config.subscriptionEditing=subscriptionEditing(config.offer.products,config.subscriptionOffers);
      const row=(await pool.query('SELECT s.client_id,c.principal_id FROM public.subscriptions s JOIN public.clients c ON c.id=s.client_id WHERE s.id=$1',[${JSON.stringify(f.id)}])).rows[0];
      const context={config,actor:{customerRef:row.client_id,principalRef:row.principal_id,operatorRef:null}};
      const actions=composeSubscriptionEditors(pool);
      const replay=await actions['subscription.command']({request:${JSON.stringify(applied.request)}},{...context,commandKey:${JSON.stringify(applied.key)}});
      assert.equal(replay.ok,true);assert.equal(replay.value.status,'replayed');
      for(const phase of ['subscription.preview','subscription.command']) {
        const request=${JSON.stringify(accepted.request)};if(phase==='subscription.preview')delete request.acceptedQuoteHash;
        const fresh=await actions[phase]({request},{...context,commandKey:${JSON.stringify(accepted.key)}});
        assert.equal(fresh.ok,false);assert.equal(fresh.code,'subscription_reprice_terms_not_admitted');
      }
    } finally {await pool.end()}`;
  execFileSync('docker',['compose','--project-name',composeProject,'exec','-T','--user','node','application','node','--experimental-strip-types','--input-type=module'],
    { input: code,stdio: ['pipe','pipe','pipe'],timeout: 30000 });
  expect(await f.read()).toEqual(before); expect(writes()).toEqual(counts);
});

test('replays a classic receipt through the mounted route after a real sized opt-in', async ({ page,baseURL,composeProject }) => {
  const f = await nativeSubscription(page,baseURL,composeProject);
  const request = await f.classicRequest();
  request.base[0]!.qty++;
  const first = await f.apply(request);
  await f.optIn();
  expect((await f.read()).offerVersion).toBe('sized.v1');
  const counts = () => f.rows(`SELECT
    (SELECT count(*) FROM public.subscription_events WHERE subscription_id='${f.id}') AS events,
    (SELECT count(*) FROM public.subscription_quote_previews WHERE subscription_id='${f.id}') AS quotes,
    (SELECT count(*) FROM public.subscription_command_receipts WHERE subscription_id='${f.id}') AS receipts`);
  const after = counts();
  const replay = await f.action('subscription.command', { request: first.request }, first.key);
  expect(replay.body.ok).toBe(true);
  expect(replay.body.value).toEqual({ ...first.result, status: 'replayed', originalStatus: first.result.status });
  const changed = { ...first.request, planDays: request.planDays + 1 };
  expect((await f.action('subscription.command', { request: changed }, first.key)).body)
    .toMatchObject({ ok: false, code: 'subscription_command_idempotency_conflict' });
  expect(counts()).toEqual(after);
});

for (const first of ['edit','pause'] as const) test(`mounted ${first} and the other command wait on the shared command key before the subscription`, async ({ page,baseURL,composeProject }) => {
  const f = await nativeSubscription(page,baseURL,composeProject);
  const request = await f.classicRequest();
  request.base[0]!.qty++;
  const accepted = await f.accepted(request);
  expect(accepted.key).toMatch(/^[a-f0-9-]{36}$/u);
  const actor = f.uuid(String(f.rows(`SELECT c.principal_id FROM public.subscriptions s JOIN public.clients c ON c.id=s.client_id WHERE s.id='${f.id}'`)[0]!.principal_id));
  const child = spawn('docker', ['compose','--project-name',composeProject,'exec','-T','database',
    'psql','-X','-v','ON_ERROR_STOP=1','-Aqt','-U','starter_install','-d','neutral_store'], { stdio: ['pipe','pipe','ignore'] });
  const exited = once(child, 'close');
  let ready = '';
  child.stdout.setEncoding('utf8').on('data', chunk => ready += chunk);
  const waiting = () => {
    const pid = Number(ready.trim());
    return Number(f.rows(`SELECT count(*) FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`)[0]!.count);
  };
  const edit = () => f.action('subscription.command', { request: accepted.request }, accepted.key);
  const pause = () => f.action('subscription.command', { action: 'pause', subscriptionRef: f.id, pausePreset: '2_weeks' }, accepted.key);
  const arrivals = first === 'edit' ? [edit, pause] : [pause, edit];
  const pending: Array<ReturnType<typeof edit>> = [];
  try {
    child.stdin.write(`BEGIN; SELECT pg_advisory_xact_lock(hashtextextended('${actor}'::uuid::text||':'||'${accepted.key}',0)); SELECT pg_backend_pid();
`);
    await expect.poll(() => Number(ready.trim())).toBeGreaterThan(0);
    for (const invoke of arrivals) {
      pending.push(invoke());
      await expect.poll(waiting).toBe(pending.length);
      expect(f.rows(`SELECT id FROM public.subscriptions WHERE id='${f.id}' FOR UPDATE NOWAIT`)).toEqual([{ id: f.id }]);
    }
  } finally { child.stdin.end('ROLLBACK;\n'); await exited; }
  const results = (await Promise.all(pending)).map(item => item.body);
  expect(results.filter(result => result.ok)).toHaveLength(1);
  expect(results.find(result => !result.ok)?.code).toBe('subscription_command_idempotency_conflict');
});


test('mounted edit then pause serialize on the same subscription with distinct command keys', async ({ page,baseURL,composeProject }) => {
  const f = await nativeSubscription(page,baseURL,composeProject);
  const request = await f.classicRequest();
  request.base[0]!.qty++;
  const accepted = await f.accepted(request);
  const { expectedTemplateVersion } = request;
  if (expectedTemplateVersion === undefined) throw new Error('fixture_template_version_required');
  const editKey = f.uuid(accepted.key), pauseKey = randomUUID();
  const actor = f.uuid(String(f.rows(`SELECT c.principal_id FROM public.subscriptions s JOIN public.clients c ON c.id=s.client_id WHERE s.id='${f.id}'`)[0]!.principal_id));
  const receipts = () => f.rows(`SELECT idempotency_key,status,result->>'eventId' AS event_id FROM public.subscription_command_receipts
    WHERE idempotency_key IN ('${editKey}','${pauseKey}') ORDER BY idempotency_key`);
  const events = () => f.rows(`SELECT id FROM public.subscription_events WHERE subscription_id='${f.id}' ORDER BY id`);
  const windows = () => f.rows(`SELECT event_id,pause_preset FROM public.subscription_pause_windows WHERE subscription_id='${f.id}' ORDER BY id`);
  expect(editKey).not.toBe(pauseKey);
  const before = { receipts: receipts(),events: events(),windows: windows() };
  const child = spawn('docker',['compose','--project-name',composeProject,'exec','-T','database',
    'psql','-X','-v','ON_ERROR_STOP=1','-Aqt','-U','starter_install','-d','neutral_store'],{ stdio: ['pipe','pipe','ignore'] });
  const exited = once(child,'close');
  let ready = '';
  child.stdout.setEncoding('utf8').on('data',chunk => ready += chunk);
  const edit = () => f.action('subscription.command',{ request: accepted.request },editKey);
  const pause = () => f.action('subscription.command',{ action: 'pause',subscriptionRef: f.id,pausePreset: '2_weeks' },pauseKey);
  // Match each request by its granted advisory lock. The pause may wait on the
  // row holder or queue behind the edit's tuple lock, depending on PostgreSQL.
  const waiters = () => f.rows(`SELECT keys.command,locks.pid,pg_blocking_pids(locks.pid) AS blocked_by
    FROM (VALUES ('edit',hashtextextended('${actor}'::uuid::text||':${editKey}',0)),
                 ('pause',hashtextextended('${actor}'::uuid::text||':${pauseKey}',0))) keys(command,digest)
    JOIN pg_locks locks ON locks.locktype='advisory' AND locks.granted AND locks.objsubid=1
      AND locks.classid::bigint=((keys.digest >> 32) & 4294967295) AND locks.objid::bigint=(keys.digest & 4294967295)
    ORDER BY keys.command`);
  const pending: Array<ReturnType<typeof edit>> = [];
  try {
    child.stdin.write(`BEGIN; WITH locked AS MATERIALIZED (SELECT id FROM public.subscriptions WHERE id='${f.id}' FOR UPDATE)
SELECT pg_backend_pid() FROM locked;
`);
    await expect.poll(() => Number(ready.trim())).toBeGreaterThan(0);
    const holder = Number(ready.trim());
    pending.push(edit());
    await expect.poll(waiters).toEqual([{ command: 'edit',pid: expect.any(Number),blocked_by: [holder] }]);
    const editPid = Number(waiters()[0]!.pid);
    pending.push(pause());
    await expect.poll(() => {
      const blocked = waiters().find(row => row.command === 'pause')?.blocked_by;
      return Array.isArray(blocked) && (blocked.includes(holder) || blocked.includes(editPid));
    }).toBe(true);
    expect({ receipts: receipts(),events: events(),windows: windows() }).toEqual(before);
  } finally { child.stdin.end('ROLLBACK;\n'); await exited; }
  const [edited,paused] = await Promise.all(pending);
  expect(edited?.body).toMatchObject({ ok: true,value: { status: 'applied',eventId: expect.any(String) } });
  expect(paused?.body).toMatchObject({ ok: true,value: { outcome: 'applied',eventId: expect.any(String) } });
  expect(receipts()).toEqual(expect.arrayContaining([
    { idempotency_key: editKey,status: 'applied',event_id: edited?.body.value.eventId },
    { idempotency_key: pauseKey,status: 'applied',event_id: paused?.body.value.eventId },
  ]));
  expect(receipts()).toHaveLength(2);
  expect(events()).toHaveLength(before.events.length + 2);
  expect(windows()).toEqual([{ event_id: paused?.body.value.eventId,pause_preset: '2_weeks' }]);
  expect(f.rows(`SELECT status,template_version FROM public.subscriptions WHERE id='${f.id}'`))
    .toEqual([{ status: 'paused',template_version: expectedTemplateVersion + 1 }]);
});

test('mounted edit receipt refuses exact replay from a second signed-in customer', async ({ browser,page,baseURL,composeProject }) => {
  const owner = await nativeSubscription(page,baseURL,composeProject);
  const request = await owner.classicRequest();
  request.base[0]!.qty++;
  const applied = await owner.apply(request);
  const context = await browser.newContext();
  try {
    const other = await nativeSubscription(await context.newPage(),baseURL,composeProject);
    expect(other.id).not.toBe(owner.id);
    const key = owner.uuid(applied.key);
    const ledger = () => ({
      receipts: owner.rows(`SELECT actor_id,subscription_id,status,result FROM public.subscription_command_receipts WHERE idempotency_key='${key}' ORDER BY id`),
      events: owner.rows(`SELECT id FROM public.subscription_events WHERE subscription_id IN ('${owner.id}','${other.id}') ORDER BY id`),
      quotes: owner.rows(`SELECT id FROM public.subscription_quote_previews WHERE subscription_id IN ('${owner.id}','${other.id}') ORDER BY id`),
    });
    const before = { ledger: ledger(),owner: await owner.read(),other: await other.read() };
    expect(before.ledger.receipts).toHaveLength(1);
    expect(before.ledger.receipts[0]).toMatchObject({ subscription_id: owner.id,status: 'applied' });
    const result = await other.action('subscription.command',{ request: applied.request },applied.key);
    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({ ok: false,code: 'subscription_command_forbidden' });
    expect(result.body).not.toHaveProperty('value');
    expect({ ledger: ledger(),owner: await owner.read(),other: await other.read() }).toEqual(before);
  } finally { await context.close(); }
});

/** Operations, portability, lifecycle, and risk installed-consumer proofs. */
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import ts from "typescript";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PORTABILITY_CONSUMER_PROOF } from "../portability-consumer-proof.ts";
import { consumerTsBuildInfo } from "./compiler.ts";
import { command, consumerNode } from "./harness.ts";

export const RISK_WORKFLOW_PROOFS = ["admin", "NodeNext", "Bundler", "isolation"] as const;

/** Useful operations proof from the installed artifact; no provider or optional SDK is loaded. */
export function proveOperationsConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import * as operations from "@openlup/platform/operations";
import * as contracts from "@openlup/platform/operations/contracts";
import * as server from "@openlup/platform/operations/server";
assert.deepEqual(Object.keys(contracts), []);
assert.equal(operations.buildAlertsOverview([], null, new Date("2026-10-26T12:00:00Z")).health, "unknown");
const calls=[];
const clients=operations.createOperationsClients(async (path,schema,options)=>{
  calls.push({path,options});
  return schema.parse(path.endsWith("/update")?{key:options.body.key,saved:true}:{settings:{"jobs.enabled":true},adminUsers:[]});
});
assert.deepEqual(await clients.getAdminSettings("synthetic-token"),{settings:{"jobs.enabled":true},adminUsers:[]});
assert.deepEqual(await clients.updateAdminSetting("synthetic-token",{key:"jobs.enabled",value:false}),{key:"jobs.enabled",saved:true});
assert.equal(calls[0].options.headers.get("authorization"),"Bearer synthetic-token");
assert.equal(calls[1].options.method,"POST");
const receipts=new Map();let writes=0;
const executor={async query(sql,values){
  if(!sql.includes("platform_control_set_control"))return {rows:[]};
  const [operator,key,fingerprint]=values;
  assert.equal(operator,"operator");assert.match(fingerprint,/^[a-f0-9]{64}$/);
  const prior=receipts.get(key);
  if(prior){if(prior.fingerprint!==fingerprint)throw Object.assign(Error("private database details"),{code:"23505"});return {rows:[{...prior.row,replayed:true}]};}
  writes++;const row={action:"set-control",replayed:false,revision:writes,recorded_at:"2026-10-26T12:00:00Z"};receipts.set(key,{fingerprint,row});return {rows:[row]};
}};
function response(){return {statusCode:0,payload:null,headers:{},setHeader(name,value){this.headers[name]=value;},status(code){this.statusCode=code;return this;},json(value){this.payload=value;return this;},end(){return this;}};}
const command={action:"set-control",idempotencyKey:"control-key",controlKey:"jobs.enabled",enabled:true};
const handler=server.createPlatformControlPlaneHandler({port:server.createPlatformControlPlanePort(executor,"operator"),authorizeAdmin:async()=>true,responseRequestId:()=>"request-operations"});
let res=response();await handler({method:"POST",body:command},res);assert.equal(res.statusCode,200);assert.equal(res.payload.data.replayed,false);assert.equal(res.headers["x-request-id"],"request-operations");
res=response();await handler({method:"POST",body:command},res);assert.equal(res.payload.data.replayed,true);assert.equal(writes,1);
res=response();await handler({method:"POST",body:{...command,enabled:false}},res);assert.equal(res.statusCode,409);assert(!JSON.stringify(res.payload).includes("private database details"));assert.equal(writes,1);
res=response();await handler({method:"POST",body:{...command,enabled:"wrong"}},res);assert.equal(res.statusCode,400);assert.equal(writes,1);
res=response();await server.createPlatformControlPlaneHandler({port:server.createPlatformControlPlanePort(executor,"operator"),authorizeAdmin:async()=>false})({method:"POST",body:command},res);assert.equal(res.statusCode,401);assert.equal(writes,1);
res=response();await server.createPlatformControlPlaneHandler({port:{readControlPlane:async()=>({controls:"invalid"}),mutateControlPlane:async()=>null},authorizeAdmin:async()=>true})({method:"GET"},res);assert.equal(res.statusCode,502);
let heartbeats=0;
const port={readControlPlane:async()=>({controls:[],alerts:[],jobs:[{jobName:"refresh-example",enabled:true,lastStatus:"failed"}]}),mutateControlPlane:async()=>{heartbeats++;return {replayed:false};}};
const dry=await server.runControlPlaneWatchdogTick(port,new Date("2026-10-26T12:00:00Z"),true);assert.equal(dry.body.health,"degraded");assert.equal(heartbeats,0);
const tick=await server.runControlPlaneWatchdogTick(port,new Date("2026-10-26T12:00:00Z"),false);assert.equal(tick.body.heartbeatRecorded,true);assert.equal(heartbeats,1);
await assert.rejects(import("@openlup/platform/operations/server/internal"),{code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
`);
}

/** Installed server entry: actual private bytes, replay and injected-row refusals without peers. */
export function provePortabilityConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import * as portability from "@openlup/platform/portability";
assert.deepEqual(Object.keys(portability).sort(),["ObjectTransferError","PostgresTransferError","captureCompatiblePostgresRows","copyTransferObjects","createFilesystemTransferObjects","restoreCompatiblePostgresRows"].sort());
const {copyTransferObjects,createFilesystemTransferObjects,captureCompatiblePostgresRows,restoreCompatiblePostgresRows}=portability;
const root=await mkdtemp(join(await realpath(process.cwd()),"portability-"));
try {
 const bytes=Buffer.from("private installed object"),object={key:"nested/private",version:"v1",bytes:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex"),metadata:{contentType:"application/octet-stream"},access:"source-private"};
 const source=await createFilesystemTransferObjects({root:join(root,"source"),maximumObjectBytes:1024,access:"source-private"});
 const targetOptions={root:join(root,"target"),maximumObjectBytes:1024,access:"target-private"};
 let destination=await createFilesystemTransferObjects(targetOptions);
 await source.createIfAbsent(object,bytes);
 const input={inventory:{sourceId:"installed-source",snapshot:{kind:"quiesced",id:"snapshot-1"},objects:[object]},source,destination,accessMapping:{"source-private":"target-private"},maximumObjectBytes:1024,maximumTotalBytes:1024};
 await assert.rejects(copyTransferObjects({...input,checkpoint:async()=>{throw Error("checkpoint interrupted");}}),/checkpoint interrupted/,"installed byte copy must reach verified checkpoint");
 destination=await createFilesystemTransferObjects(targetOptions);
 assert.deepEqual(await copyTransferObjects({...input,destination}),{copied:0,replayed:1,verifiedKeys:[object.key]});
 const read=await destination.read(object.key,"v1"),chunks=[];for await(const chunk of read.body)chunks.push(chunk);
 assert.deepEqual(Buffer.concat(chunks),bytes);
 assert.deepEqual(read.object,{...object,access:"target-private",lineage:{sourceId:"installed-source",snapshotId:"snapshot-1",sourceVersion:"v1"}});
 await assert.rejects(destination.read("absent"),{code:"absent"});
 await assert.rejects(destination.read(object.key,"v2"),{code:"version_conflict"});
 await assert.rejects(destination.createIfAbsent({...object,key:"public",access:"public"},bytes),{code:"denied"});
 const raw='{"id":"11111111-1111-4111-8111-111111111111","payload":{"large":9007199254740993}}';
 const columns=[{name:"id",type:"uuid",key:true,generated:"",identity:""},{name:"payload",type:"jsonb",key:false,generated:"",identity:""}];
 let stored=false,trigger=false,conflict=false;
 const db={async query(sql,values){
  if(sql.includes("transaction_read_only"))return {rows:[{readonly:"on",isolation:"repeatable read"}]};
  if(sql.includes("session_replication_role"))return {rows:[{mode:"origin"}]};
  if(sql.includes("pg_catalog.pg_attribute"))return {rows:columns};
  if(sql.includes("pg_catalog.pg_trigger"))return {rows:trigger?[{}]:[]};
  if(sql.startsWith("SELECT to_jsonb(t)::text"))return {rows:[{value:raw}]};
  if(sql.startsWith("INSERT")){assert.deepEqual(values[0],[raw]);const prior=stored;stored=true;return {rows:prior?[]:[{inserted:1}]};}
  if(sql.includes("to_jsonb(t) ="))return {rows:[{ord:1,identical:!conflict}]};
  assert(sql.startsWith("SET LOCAL")||sql.startsWith("LOCK TABLE"));return {rows:[]};
 }};
 const packet=await captureCompatiblePostgresRows({source:{withSnapshot:work=>work(db)},sourceId:"injected-source",catalogueId:"injected-profile",tables:["outbox_events"],maximumRows:10,maximumBytes:1024});
 assert.equal(packet.tables[0].rows[0],raw);
 const restore={target:{withTransaction:work=>work(db)},catalogueId:"injected-profile",packet};
 assert.equal((await restoreCompatiblePostgresRows(restore)).inserted,1);
 assert.equal((await restoreCompatiblePostgresRows(restore)).replayed,1);
 trigger=true;await assert.rejects(restoreCompatiblePostgresRows(restore),{code:"insert_trigger_requires_owner"});
 trigger=false;conflict=true;await assert.rejects(restoreCompatiblePostgresRows(restore),{code:"target_conflict"});
} finally {await rm(root,{recursive:true,force:true});}
`);
}

/** Installed lifecycle operations retain file ownership and finite legacy-role refusals. */
export function proveLifecycleConsumer(consumer: string): void {
  // Resolve the installed declaration as an ESM consumer. Its module value excludes type-only re-exports.
  const options = { module: ts.ModuleKind.NodeNext, types: [], noLib: true };
  const entry = ts.resolveModuleName("@openlup/platform/lifecycle", join(consumer, "proof.mts"), options, ts.sys,
    undefined, undefined, ts.ModuleKind.ESNext).resolvedModule;
  assert.ok(entry, "installed lifecycle exports require a declaration entry");
  const program = ts.createProgram([entry.resolvedFileName], options);
  const source = program.getSourceFile(entry.resolvedFileName);
  const checker = program.getTypeChecker();
  const lifecycle = source && checker.getSymbolAtLocation(source);
  assert.ok(source && lifecycle, "installed lifecycle exports require a module declaration");
  const diagnostics = [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)];
  assert.deepEqual(diagnostics.map(error => error.messageText), [], "installed lifecycle exports must resolve");
  const declared = checker.getTypeOfSymbolAtLocation(lifecycle, source).getProperties().map(symbol => symbol.name);
  const expected = [
    "APP_VERIFICATION_BOUNDARY", "AppUpgradeConflictError", "applyAppUpgrade", "checkStoreBrief", "createStorefrontEslintConfig",
    "digestStorefrontFiles", "evaluateBackgroundWorkPublishGate", "evaluateStorefrontFlow", "evaluateStorefrontPublishGate",
    "inspectLegacyPostgresInstallRoles", "parseBackgroundWorkVerdict", "parseStorefrontProofFile", "parseStorefrontVerdict",
    "planAppUpgrade", "purchaseContinuationFlow", "quoteSessionFlow", "storeBriefJsonSchema", "storefrontCapabilities", "storefrontProofFileJsonSchema",
    "storefrontSellStatus", "storefrontVerdictJsonSchema", "verifyApp",
  ];
  const checkoutNames = ["checkoutGoalSchema", "evaluateCheckoutGoal", "hasStorefrontPurchaseEvidence", "storefrontFlows", "storefrontScenarioResult"];
  const checkout = checker.getExportsOfModule(lifecycle).some(symbol => checkoutNames.includes(symbol.name));
  if (checkout) expected.push(...checkoutNames);
  assert.deepEqual(declared.sort(), expected.sort(), "installed lifecycle exports require a complete set of declared values");
  consumerNode(consumer, `
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {promises as fs} from "node:fs";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import * as lifecycle from "@openlup/platform/lifecycle";
assert.deepEqual(Object.keys(lifecycle).sort(),${JSON.stringify(expected)},"installed lifecycle exports must match the declared API");
const checkout=${checkout};
if(checkout){
 const goal={configuration:"supplements",client:"managed",lines:[{sku:"A",quantity:1,mode:"subscription"}]};
 assert.equal(lifecycle.checkoutGoalSchema.safeParse(goal).success,false);
 assert.equal(lifecycle.checkoutGoalSchema.safeParse({...goal,cadenceDays:28}).success,true);
}
assert.equal(lifecycle.evaluateBackgroundWorkPublishGate({verdicts:[],expectedStoreId:"s1",expectedBuildId:"b1",configuration:"node-postgres",expectedConfigDigest:"sha256:0",requiredScenarios:["sc1"]}).state,"refused");
assert.ok(Object.isFrozen(lifecycle.storefrontCapabilities)&&lifecycle.storefrontCapabilities.length>0&&lifecycle.storefrontCapabilities.every((entry)=>typeof entry.level==="string"));
const roleRequest={migrationLogin:"migration",runtimeLogin:"migration",roleMode:"installer-managed"};
const role={name:"migration",login:true,superuser:true,inherit:false,createRole:false,createDatabase:false,replication:false,bypassRls:false};
const observed={database:"synthetic",currentUser:"migration",sessionUser:"migration",roles:[role],memberships:[]};
let queries=0;
const query=async(sql,values)=>{queries++;assert.ok(sql.startsWith("SELECT "));assert.deepEqual(values,[["anon","authenticated","platform_acquisition_owner","platform_acquisition_runtime","migration"]]);return {rows:[observed]};};
const qualified=await lifecycle.inspectLegacyPostgresInstallRoles({query},roleRequest);
assert.equal(queries,1);assert.equal(qualified.scope,"legacy-fresh-bootstrap-role-prerequisites");
assert.equal(qualified.rolePrerequisitesMet,true);assert.deepEqual(qualified.blockers,[]);
const refused=await lifecycle.inspectLegacyPostgresInstallRoles({query:async()=>({rows:[{...observed,roles:[{...role,superuser:false}]}]})},roleRequest);
assert.equal(refused.rolePrerequisitesMet,false,"installed role observation must retain superuser refusal");
assert.deepEqual(refused.blockers,[{code:"legacy_bootstrap_requires_superuser"}]);
await assert.rejects(lifecycle.inspectLegacyPostgresInstallRoles({query:async()=>{throw new Error("synthetic private driver detail");}},roleRequest),{message:"postgres_install_observation_failed"});
const root=await fs.mkdtemp(join(await fs.realpath(process.cwd()),"app-upgrade-"));
try {
 const from={version:"example-N-1",schema:{min:1,max:2},files:{"generated/entry.mjs":"export const revision = 1;\\n","generated/second.txt":"old\\n","theme.css":"original\\n"}};
 const to={version:"example-N",schema:{min:1,max:2},files:{"generated/entry.mjs":"export const revision = 2;\\n","generated/second.txt":"new\\n","theme.css":"original\\n"}};
 await fs.mkdir(join(root,"generated"));
 for(const [path,bytes] of Object.entries(from.files))await fs.writeFile(join(root,path),bytes);
 await fs.writeFile(join(root,"brand.txt"),"adopter brand");
 await fs.writeFile(join(root,"theme.css"),"adopter theme");
 const input={root,from,to,schemaVersion:2};
 assert.deepEqual((await lifecycle.planAppUpgrade(input)).conflicts,[]);
 assert.equal(await fs.readFile(join(root,"generated/entry.mjs"),"utf8"),from.files["generated/entry.mjs"],"planning must not write");
 await fs.writeFile(join(root,"generated/entry.mjs"),"local managed edit");
 await assert.rejects(lifecycle.applyAppUpgrade(input),lifecycle.AppUpgradeConflictError);
 assert.equal(await fs.readFile(join(root,"generated/entry.mjs"),"utf8"),"local managed edit");
 assert.equal(await fs.readFile(join(root,"generated/second.txt"),"utf8"),from.files["generated/second.txt"],"conflict must precede other writes");
 await fs.writeFile(join(root,"generated/entry.mjs"),from.files["generated/entry.mjs"]);
 const child=\`import {promises as fs} from "node:fs";import {applyAppUpgrade} from "@openlup/platform/lifecycle";const rename=fs.rename.bind(fs);fs.rename=async(...args)=>{await rename(...args);process.kill(process.pid,"SIGKILL");await new Promise(()=>{});};await applyAppUpgrade(JSON.parse(process.argv[1]));\`;
 assert.throws(()=>execFileSync(process.execPath,["--input-type=module","-e",child,JSON.stringify(input)],{cwd:process.cwd(),timeout:5000,stdio:["ignore","pipe","pipe"]}),error=>error.signal==="SIGKILL","installed app upgrade must reach atomic replacement");
 assert.equal(await fs.readFile(join(root,"generated/entry.mjs"),"utf8"),to.files["generated/entry.mjs"]);
 assert.deepEqual((await lifecycle.applyAppUpgrade(input)).applied,["generated/second.txt"]);
 assert.deepEqual((await lifecycle.applyAppUpgrade(input)).applied,[]);
 assert.equal((await import(pathToFileURL(join(root,"generated/entry.mjs")).href)).revision,2);
 assert.equal(await fs.readFile(join(root,"brand.txt"),"utf8"),"adopter brand");
 assert.equal(await fs.readFile(join(root,"theme.css"),"utf8"),"adopter theme");
 await assert.rejects(lifecycle.applyAppUpgrade({...input,schemaVersion:3}),lifecycle.AppUpgradeConflictError);
 await assert.rejects(import("@openlup/platform/lifecycle/internal"),{code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
} finally {await fs.rm(root,{recursive:true,force:true});}
`);
}

/** Installed adapter with the complete native catalogue and an explicitly granted invoker role. */
export function proveOperationsPostgres(consumer: string, connectionString: string): void {
  const operator="b4000000-0000-4000-8000-000000000001";
  const setup=consumerNode(consumer,`
import assert from "node:assert/strict";
import pg from "pg";
import { createPostgresGatewayTypeOverrides } from "@openlup/platform/data";
import { createPlatformControlPlanePort, runControlPlaneWatchdogTick, OPERATIONS_MIGRATIONS } from "@openlup/platform/operations/server";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
assert.equal(createHash("sha256").update(readFileSync(OPERATIONS_MIGRATIONS.native.units[0].url)).digest("hex"),OPERATIONS_MIGRATIONS.native.units[0].sha256);
const client=new pg.Client({connectionString:process.argv[2],types:createPostgresGatewayTypeOverrides(pg.TypeOverrides)});await client.connect();
const operator=process.argv[3],inactive="b4000000-0000-4000-8000-000000000002";
async function snapshot(){return (await client.query("SELECT jsonb_build_object('controls',(SELECT jsonb_agg(to_jsonb(t)||jsonb_build_object('rowVersion',xmin::text) ORDER BY control_key) FROM public.platform_operational_controls t),'operations',(SELECT jsonb_agg(to_jsonb(t)||jsonb_build_object('rowVersion',xmin::text) ORDER BY idempotency_key) FROM public.platform_control_operations t),'heartbeat',(SELECT to_jsonb(t)||jsonb_build_object('rowVersion',xmin::text) FROM public.platform_job_controls t WHERE job_name='platform-watchdog')) AS state")).rows[0].state;}
try {
  await client.query("INSERT INTO public.platform_control_operators(principal_id,active) VALUES($1,true),($2,false)",[operator,inactive]);
  await client.query("CREATE ROLE operations_runtime NOLOGIN; CREATE ROLE operations_denied NOLOGIN; GRANT USAGE ON SCHEMA public TO operations_runtime; GRANT SELECT ON public.platform_control_operators,public.platform_alerts TO operations_runtime; GRANT SELECT,INSERT,UPDATE ON public.platform_operational_controls,public.platform_control_operations,public.platform_job_controls TO operations_runtime; GRANT EXECUTE ON FUNCTION public.platform_control_operator_is_active(uuid),public.platform_control_require_operator(uuid),public.platform_control_set_control(uuid,text,text,text,boolean),public.platform_control_record_heartbeat(uuid,text,text,text,integer,text,boolean),public.platform_control_list_controls(uuid),public.platform_control_list_jobs(uuid),public.platform_control_list_alerts(uuid) TO operations_runtime");
  const before=await snapshot();
  await client.query("SET ROLE operations_denied");
  assert.equal((await client.query("SELECT current_user AS role")).rows[0].role,"operations_denied");
  const denied=createPlatformControlPlanePort(client,operator);
  await assert.rejects(denied.mutateControlPlane({action:"set-control",idempotencyKey:"denied",controlKey:"jobs.enabled",enabled:true}),{name:"PlatformControlPlaneUnavailableError"});
  await assert.rejects(client.query("UPDATE public.platform_operational_controls SET enabled=false"),{code:"42501"});
  await client.query("RESET ROLE");assert.deepEqual(await snapshot(),before);
  await client.query("SET ROLE operations_runtime");
  assert.equal((await client.query("SELECT current_user AS role")).rows[0].role,"operations_runtime");
  const port=createPlatformControlPlanePort(client,operator);
  const command={action:"set-control",idempotencyKey:"m14-control",controlKey:"jobs.enabled",enabled:true};
  const first=await port.mutateControlPlane(command);assert.equal(first.replayed,false);assert.equal(first.revision,1);
  const settled=await snapshot();
  assert.deepEqual(await port.mutateControlPlane(command),{...first,replayed:true});assert.deepEqual(await snapshot(),settled);
  await assert.rejects(port.mutateControlPlane({...command,enabled:false}),{name:"PlatformControlPlaneConflictError"});assert.deepEqual(await snapshot(),settled);
  await assert.rejects(createPlatformControlPlanePort(client,inactive).mutateControlPlane({...command,idempotencyKey:"inactive"}),{name:"PlatformControlPlaneUnavailableError"});assert.deepEqual(await snapshot(),settled);
  // Grants are confined to operations. A neighboring domain write still refuses.
  await assert.rejects(client.query("UPDATE public.subscriptions SET cadence_days=cadence_days"),{code:"42501"});
  const revised=await port.mutateControlPlane({...command,idempotencyKey:"m14-control-2",enabled:false});assert.equal(revised.revision,2);
  assert.deepEqual((await port.readControlPlane({})).controls,[{controlKey:"jobs.enabled",enabled:false,revision:2,updatedAt:revised.recordedAt}]);
  const dryBefore=await snapshot();await runControlPlaneWatchdogTick(port,new Date("2026-10-26T12:00:00Z"),true);assert.deepEqual(await snapshot(),dryBefore);
  const heartbeat={action:"record-heartbeat",idempotencyKey:"m14-heartbeat",health:"degraded",firingCount:1,maxSeverity:"p1",promotionReady:false};
  const beat=await port.mutateControlPlane(heartbeat);assert.equal(beat.replayed,false);assert.equal(beat.revision,null);
  const durable=await snapshot();
  assert.equal(durable.heartbeat.last_status,"success");assert.equal(durable.heartbeat.active_driver,"operator");
  assert.equal(durable.heartbeat.last_success_at,beat.recordedAt);assert.deepEqual(durable.heartbeat.metadata,{health:"degraded",firingCount:1,maxSeverity:"p1",promotionReady:false});
  assert.deepEqual(await port.mutateControlPlane(heartbeat),{...beat,replayed:true});assert.deepEqual(await snapshot(),durable);
  await assert.rejects(port.mutateControlPlane({...heartbeat,firingCount:2}),{name:"PlatformControlPlaneConflictError"});assert.deepEqual(await snapshot(),durable);
  process.stdout.write(JSON.stringify({first,beat,durable}));
} finally {await client.query("RESET ROLE");await client.end();}
`,[connectionString,operator]);
  const expected=JSON.parse(setup);
  // A second independent consumer process reconstructs the adapter against the same durable state.
  const restarted=consumerNode(consumer,`
import assert from "node:assert/strict";
import pg from "pg";
import { createPostgresGatewayTypeOverrides } from "@openlup/platform/data";
import { createPlatformControlPlanePort } from "@openlup/platform/operations/server";
const client=new pg.Client({connectionString:process.argv[2],types:createPostgresGatewayTypeOverrides(pg.TypeOverrides)});await client.connect();
try {
  await client.query("SET ROLE operations_runtime");assert.equal((await client.query("SELECT current_user AS role")).rows[0].role,"operations_runtime");
  const port=createPlatformControlPlanePort(client,process.argv[3]);
  const first=await port.mutateControlPlane({action:"set-control",idempotencyKey:"m14-control",controlKey:"jobs.enabled",enabled:true});
  const beat=await port.mutateControlPlane({action:"record-heartbeat",idempotencyKey:"m14-heartbeat",health:"degraded",firingCount:1,maxSeverity:"p1",promotionReady:false});
  const durable=(await client.query("SELECT jsonb_build_object('controls',(SELECT jsonb_agg(to_jsonb(t)||jsonb_build_object('rowVersion',xmin::text) ORDER BY control_key) FROM public.platform_operational_controls t),'operations',(SELECT jsonb_agg(to_jsonb(t)||jsonb_build_object('rowVersion',xmin::text) ORDER BY idempotency_key) FROM public.platform_control_operations t),'heartbeat',(SELECT to_jsonb(t)||jsonb_build_object('rowVersion',xmin::text) FROM public.platform_job_controls t WHERE job_name='platform-watchdog')) AS state")).rows[0].state;
  process.stdout.write(JSON.stringify({first,beat,durable}));
} finally {await client.query("RESET ROLE");await client.end();}
`,[connectionString,operator]);
  const actual=JSON.parse(restarted);
  assert.deepEqual(actual,{first:{...expected.first,replayed:true},beat:{...expected.beat,replayed:true},durable:expected.durable});
  console.log("Operations installed native proof PASS (explicit invoker role, denied neighbor, durable replay/conflict/checkOnly/process restart)");
}

/** Selected-row recovery from installed bytes against the already-owned canonical database. */
export function provePortabilityPostgres(consumer: string, connectionString: string): void {
  consumerNode(consumer, PORTABILITY_CONSUMER_PROOF, [connectionString]);
}

/** M15 preliminary packed paid-order trial: useful assessment, refusal and no pg runtime peer. */
export function proveRiskConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import * as contracts from "@openlup/platform/risk/contracts";
import { adminRiskCasesListRequestSchema } from "@openlup/platform/risk";
import { createOrderPaidRiskAssessmentPort, createPostgresRiskControlPorts, riskSubjectHash } from "@openlup/platform/risk/server";
assert.deepEqual(Object.keys(contracts),[]);
assert.deepEqual(adminRiskCasesListRequestSchema.parse({}),{page:1,pageSize:25});
const writes=[];
const order={id:"order-a",clientId:null,subtotalCents:900,discountCents:0,shippingCents:0,shippingDiscountCents:0,taxCents:0,totalCents:900,currency:"XTS",mode:"one_time",metadata:{}};
const deps={mode:"shadow",evidencePort:{readOrder:async()=>order,readSucceededPaymentIntent:async()=>({id:"payment-a",amountCents:900,currency:"XTS"})},blocklistPort:{checkExactBlocklist:async()=>({blocked:false,reasonCodes:[]})},assessmentPort:{assessPaidOrder:async request=>{writes.push(request);return {assessmentId:"assessment-a",caseId:null,holdId:null,decision:"allow",holdOpened:false,replayed:false};}}};
const input={orderUuid:"order-a",outboxEventId:"event-a",signal:new AbortController().signal};
assert.deepEqual(await createOrderPaidRiskAssessmentPort(deps).assessPaidOrder(input),{kind:"allow",detail:{assessmentId:"assessment-a"}});
assert.equal(writes[0].idempotencyKey,"risk:event-a:order-a");
assert.equal(writes[0].subjectRefs[0].subjectHash,riskSubjectHash("order","order-a"));
assert.deepEqual(await createOrderPaidRiskAssessmentPort({...deps,evidencePort:{...deps.evidencePort,readSucceededPaymentIntent:async()=>null}}).assessPaidOrder(input),{kind:"retryable",reason:"risk_payment_intent_not_ready"});
assert.equal(writes.length,1);
assert.equal(typeof createPostgresRiskControlPorts,"function");
await assert.rejects(import("@openlup/platform/dist/risk/server/orderPaidRiskPort.js"),error=>error.code==="ERR_PACKAGE_PATH_NOT_EXPORTED");
`);
}

/** Consume R2 from the existing disposable installed-artifact harness. */
export function proveRiskWorkflowConsumer(consumer: string, compiler: string, proof: typeof RISK_WORKFLOW_PROOFS[number]): void {
  if (proof === "admin") {
    consumerNode(consumer, `
import assert from "node:assert/strict";
import { createBffResponder } from "@openlup/platform/bff";
import { createRiskBindings, createSupabaseRiskAdminPort } from "@openlup/platform/risk/server";
const caseId="11111111-1111-4111-8111-111111111111", actor="22222222-2222-4222-8222-222222222222", at="2026-01-01T00:00:00.000Z";
const row={id:caseId,assessment_id:"33333333-3333-4333-8333-333333333333",status:"approved",severity:"high",decision:"manual_review",risk_score:60,reason_codes:[],order_id:null,client_id:null,payment_intent_id:null,hold_id:null,opened_at:at,updated_at:at};
const calls=[];
const client={from(table){const b={select(){return b;},eq(){return b;},order(){return b;},range:async()=>({data:[],error:null}),maybeSingle:async()=>({data:table==="risk_manual_review_cases"?row:{subject_refs:[],evidence:{sanitized:true},matched_rules:[]},error:null})};return b;},rpc:async(name,args)=>{calls.push([name,args]);return {data:{replayed:true},error:null};}};
const bound=createRiskBindings({respond:createBffResponder(),authorizeAdmin:async()=>({ok:true,userId:actor}),mutationsEnabled:()=>true,adminPort:createSupabaseRiskAdminPort(client),assessmentPort:{assessPaidOrder:async()=>({kind:"allow"})}});
let status=200,body;
const res={setHeader(){},status(value){status=value;return res;},json(value){body=value;return res;}};
await bound.decision({method:"POST",query:{},body:{caseId,decision:"note",idempotencyKey:"synthetic-decision",note:" Synthetic note "}},res);
assert.equal(status,200);assert.equal(body.ok,true);assert.equal(body.data.replayed,false);
assert.equal(body.data.case.status,"approved");assert.deepEqual(body.data.case.actionEligibility.approve,{allowed:false,reason:"case_closed"});
assert.deepEqual(body.data.case.actionEligibility.note,{allowed:true,reason:null});
assert.deepEqual(calls,[["risk_resolve_manual_review_case",{p_idempotency_key:"synthetic-decision",p_case_id:caseId,p_decision:"note",p_actor_user_id:actor,p_note:"Synthetic note",p_metadata:{}}]]);
`);
    return;
  }
  if (proof === "isolation") {
    for (const name of ["risk", "risk/contracts"]) {
      const result = buildSync({ entryPoints: [join(consumer, `node_modules/@openlup/platform/dist/${name}/index.js`)],
        platform: "browser", bundle: true, format: "esm", write: false, metafile: true, treeShaking: false });
      assert(!Object.keys(result.metafile!.inputs).some(path => path.includes("/server/") || path.includes("node:crypto")));
      if (name.endsWith("contracts")) assert.equal(result.outputFiles![0].text.trim(), "");
    }
    assert.throws(() => buildSync({ entryPoints: [join(consumer, "node_modules/@openlup/platform/dist/risk/server/index.js")],
      platform: "browser", bundle: true, write: false, logLevel: "silent" }), /node:crypto/);
    consumerNode(consumer, `
import assert from "node:assert/strict";
for (const path of ["bindings", "riskAdminCasesHandler"]) {
  await assert.rejects(import("@openlup/platform/dist/risk/server/"+path+".js"), error=>error.code==="ERR_PACKAGE_PATH_NOT_EXPORTED");
}
await assert.rejects(import("pg"),error=>error.code==="ERR_MODULE_NOT_FOUND");
`);
    return;
  }
  const file = writeRiskWorkflowConsumerSource(consumer);
  const configuration = join(consumer, "risk-workflow-tsconfig.json");
  writeFileSync(configuration, JSON.stringify({ compilerOptions: {
    target: "ES2022", module: proof === "NodeNext" ? "NodeNext" : "ESNext", moduleResolution: proof,
    strict: true, skipLibCheck: true, noEmit: true, types: ["node"], typeRoots: [join(consumer, "node_modules/@types")],
    incremental: true, tsBuildInfoFile: consumerTsBuildInfo(consumer, `risk-workflow-${proof}`),
  }, files: [file] }));
  process.stdout.write(command(process.execPath, [compiler, "-p", configuration], consumer));
}

export function writeRiskWorkflowConsumerSource(consumer: string): string {
  const file = join(consumer, "risk-workflow-consumer.ts");
  writeFileSync(file, `
import { createRiskBindings, type RiskAdminAuthorization } from "@openlup/platform/risk/server";
import { createOutboxDispatchRegistry } from "@openlup/platform/commerce/server";
import { createRiskContribution } from "@openlup/platform/composition";
import type { RiskAdminWritePort } from "@openlup/platform/risk/contracts";
import type { HttpRequest, HttpResponse } from "@openlup/platform/http";
declare const deps: Parameters<typeof createRiskBindings>[0];
declare const req: HttpRequest, res: HttpResponse;
const bound = createRiskBindings(deps);
const handled: Promise<void> = bound.decision(req, res);
const slot: Pick<Parameters<typeof createOutboxDispatchRegistry>[0], "riskPort" | "riskEnabled"> = bound.outboxRisk;
const trusted: RiskAdminAuthorization = { ok: true, userId: "synthetic-actor" };
// @ts-expect-error successful authorization must provide the trusted actor
const untrusted: RiskAdminAuthorization = { ok: true };
// @ts-expect-error write ports require actor injection
const missingActor: Parameters<RiskAdminWritePort["decideCase"]>[0] = { caseId: "synthetic-case", decision: "note", idempotencyKey: "synthetic-decision" };
// @ts-expect-error a handler requires its injected BFF responder
createRiskBindings({ authorizeAdmin: deps.authorizeAdmin, adminPort: deps.adminPort, assessmentPort: deps.assessmentPort, mutationsEnabled: deps.mutationsEnabled });
const contribution = createRiskContribution({ version: "0.0.0", requiredSchema: { version: "synthetic", migration: "synthetic", objects: [] }, assessPaidOrder: bound.outboxRisk.riskPort.assessPaidOrder, routes: [{ id: "synthetic-route", handle: bound.list }] });
void [handled, slot, trusted, untrusted, missingActor, contribution];
`);
  return file;
}

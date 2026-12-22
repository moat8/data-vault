import {afterAll,beforeAll,expect,it} from "vitest";
import {ConnectionLifecycleService} from "../../src/modules/connections/connection-lifecycle.service.js";
import {SourceRegistry} from "../../src/modules/ingestion/source-registry.js";
import type {Extractor,SourcePlugin} from "../../src/modules/ingestion/source-plugin.js";
import {stableIdToken} from "../../src/modules/export/path-rules.js";
import {resumable} from "../../src/modules/ingestion/resumable.js";
import {defineTeamsSource} from "../../src/modules/ingestion/sources/teams/native-source.js";
import type {TeamsRaw} from "../../src/modules/ingestion/sources/teams/raw.js";
import {teamsMessageId} from "../../src/modules/ingestion/sources/teams/identity.js";
import {RefreshService} from "../../src/modules/refresh/refresh.service.js";
import {PulseService} from "../../src/modules/vault/pulse.service.js";
import {PrepareService} from "../../src/modules/vault/prepare.service.js";
import {ALL_CONNECTIONS} from "../../src/platform/db/scope/connection-scope.js";
import type {VaultScope} from "../../src/platform/db/scope/vault-scope.js";
import {newUuidV7} from "../../src/platform/db/uuid.js";
import {createTestAccount} from "../support/account-fixture.js";
import {readVault} from "../support/bounded-refresh.js";
import {useIntegrationSchema} from "../support/database.js";
import {describeIntegration} from "../support/describe-integration.js";
import {TEAMS_TEST_ACCOUNT as ME,TEAMS_TEST_CHANNEL as CHANNEL,TEAMS_TEST_CHAT as CHAT,TEAMS_TEST_MESSAGE as MESSAGE,TEAMS_TEST_ACCESS_TOKEN,TEAMS_MESSAGES_ROUTE,TEAMS_CHAT_MESSAGES_ROUTE,startFakeTeams} from "../support/fake-teams.js";
import {startFakeGoogle,type FakeGoogle} from "../support/fake-google.js";
import {bootApi,TEST_CLIENT_ID,TEST_CLIENT_SECRET,type TestApi} from "../support/sign-in.js";
import {testObjectStorage} from "../support/object-storage.js";

/** Real session/HTTP signing, Runtime, Manifest and Buffer; synthetic Microsoft data only. */
describeIntegration("native Teams compatibility",()=>{
 const schema=useIntegrationSchema();
 const sourceType="teams-under-test";
 let api:TestApi, google:FakeGoogle, fake:Awaited<ReturnType<typeof startFakeTeams>>;
 const CHANNEL_MESSAGE_ID=teamsMessageId("channel",CHANNEL.id,MESSAGE.id);
 const t0=Date.parse("2026-11-10T10:00:00Z"), interval=6*60*60*1000+60_000;
 beforeAll(async()=>{
  google=await startFakeGoogle(TEST_CLIENT_ID,TEST_CLIENT_SECRET);
  fake=await startFakeTeams();
  await testObjectStorage();
  api=await bootApi({schema:schema.name,googleUrl:google.url});
  const real=defineTeamsSource(fake.origin);
  const extractor:Extractor<Record<string,never>,TeamsRaw>={enumerate:(session,context)=>resumable((async function*(){
    const iterator=real.extractor.enumerate!(session,context)[Symbol.asyncIterator]();
    try{for(;;){let step;try{step=await iterator.next();}catch(error){yield {kind:"skip" as const,error};continue;}
      if(step.done)return;yield {kind:"entity" as const,entity:{...step.value,sourceType}};
    }}finally{await iterator.return?.();}
  })())};
  api.app.get(SourceRegistry).register({...real,sourceType,extractor,
    budget:Object.fromEntries(Object.entries(real.budget).map(([host,lane])=>[host,{...lane,refillPerMinute:6000}]))} as SourcePlugin);
 },60_000);
 afterAll(async()=>{await api?.close();await fake?.close();await google?.close();});
 async function connected(){
  api.resetRegistrationLimit();fake.reset();
  const account=await createTestAccount({api,google,schema,identity:{sub:`teams-${newUuidV7()}`,email:`teams-${newUuidV7()}@example.test`}});
  const lifecycle=api.app.get(ConnectionLifecycleService);
  const pending=await lifecycle.beginConnect(account.scope,{sourceType,typedName:"Teams 1",config:{}});
  await lifecycle.completeConnect(account.scope,pending.id,{providerAccountId:ME.id,accountName:ME.displayName,nameEntersPath:{orElse:"Teams"},credentialOwnerId:null,
    credential:{kind:"oauth2-refresh",secret:JSON.stringify({accessToken:TEAMS_TEST_ACCESS_TOKEN,refreshToken:"synthetic-refresh",clientId:"synthetic-client",clientSecret:"synthetic-secret"})}});
  return {scope:account.scope,connectionId:pending.id};
 }
 async function readAt(scope:VaultScope,at:number){
  await api.app.get(PulseService).pulse(scope,{manifestVersion:null},new Date(at));
  return readVault(api.app.get(RefreshService),scope,new Date(at));
 }
 async function rows(scope:VaultScope){
  return (await schema.query<{id:string;source_object_id:string;kind:string;path:string;content_hash:string}>(
    "select id,source_object_id,kind,path,content_hash from manifest_files where vault_id=$1 and source_type=$2 order by kind,source_object_id",[scope.vaultId,sourceType])).rows;
 }
 it("repeats, updates and repairs the same scoped Manifest row without duplicate files",async()=>{
  const {scope,connectionId}=await connected();
  expect(await readAt(scope,t0)).toMatchObject({kind:"refreshed",failedReads:0});
  const before=await rows(scope);expect(before).toHaveLength(6);
  const original=before.find(row=>row.source_object_id===CHANNEL_MESSAGE_ID)!;
  expect(original.path).toContain(`/message/${MESSAGE.body.content}__${stableIdToken(CHANNEL_MESSAGE_ID)}.md`);
  expect(await readAt(scope,t0+interval)).toMatchObject({kind:"refreshed",failedReads:0});
  const native=await rows(scope);expect(native).toHaveLength(6);
  const replaced=native.find(row=>row.source_object_id===CHANNEL_MESSAGE_ID)!;
  expect(replaced).toEqual(original);
  fake.reply(TEAMS_MESSAGES_ROUTE,{body:{value:[{...MESSAGE,reactions:[{reactionType:"like"}]}]}});
  expect(await readAt(scope,t0+2*interval)).toMatchObject({kind:"refreshed",failedReads:0});
  const changed=(await rows(scope)).find(row=>row.source_object_id===CHANNEL_MESSAGE_ID)!;
  expect(changed).toMatchObject({id:original.id,path:original.path});expect(changed.content_hash).not.toBe(replaced.content_hash);
  const storage=await testObjectStorage();
  const stored=await storage.open(`vaults/${scope.vaultId}/objects/${changed.content_hash}`);
  expect(stored).toBeDefined();
  const bytes=await new Response(stored!.body).text();
  expect(bytes).toContain(MESSAGE.body.content);expect(bytes).toContain('"reactionType": "like"');

  const position=()=>schema.query("select last_read_at,last_full_read_at,cursor from connections where id=$1",[connectionId]);
  const beforeRepair=(await position()).rows;
  await schema.query("delete from buffer_objects where vault_id=$1",[scope.vaultId]);
  const edited={...MESSAGE,body:{contentType:"text",content:"Updated message text during repair."},reactions:[{reactionType:"heart"}]};
  fake.reply(TEAMS_MESSAGES_ROUTE,{body:{value:[edited,{...MESSAGE,id:"not-yet-discovered"}]}});
  expect(await api.app.get(RefreshService).prepareUnit(scope,{connectionId,sourceType},new Date(t0+2*interval+1_000))).toEqual({kind:"read"});
  expect((await api.app.get(PrepareService).prepare(scope,ALL_CONNECTIONS,{},[original.path])).results).toEqual([{path:original.path,outcome:"available"}]);
  const repaired=await rows(scope);expect(repaired).toHaveLength(6);
  expect(repaired.find(row=>row.source_object_id===CHANNEL_MESSAGE_ID)).toMatchObject({id:original.id,path:original.path});
  expect(repaired.find(row=>row.source_object_id===teamsMessageId("channel",CHANNEL.id,"not-yet-discovered"))).toBeUndefined();
  expect((await position()).rows).toEqual(beforeRepair);
  const repairedFile=repaired.find(row=>row.source_object_id===CHANNEL_MESSAGE_ID)!;
  const repairedObject=await storage.open(`vaults/${scope.vaultId}/objects/${repairedFile.content_hash}`);
  expect(await new Response(repairedObject!.body).text()).toContain(edited.body.content);
  // An ordinary read may rename the leaf after a subject/body edit; Prepare must not.
  fake.reply(TEAMS_MESSAGES_ROUTE,{body:{value:[edited]}});
  expect(await readAt(scope,t0+3*interval)).toMatchObject({kind:"refreshed",failedReads:0});
  const renamed=await rows(scope);expect(renamed).toHaveLength(6);
  expect(renamed.find(row=>row.source_object_id===CHANNEL_MESSAGE_ID)).toMatchObject({id:original.id});
  expect(renamed.find(row=>row.source_object_id===CHANNEL_MESSAGE_ID)!.path).toContain(edited.body.content);
  expect(renamed.some(row=>row.path===original.path)).toBe(false);
  expect(fake.calls.every(call=>call.method==="GET"&&call.authorization===`Bearer ${TEAMS_TEST_ACCESS_TOKEN}`)).toBe(true);
 },60_000);
 it("keeps existing messages when a channel is refused, and deletes one its listing no longer names",async()=>{
  api.resetRegistrationLimit();
  const {scope}=await connected();
  fake.reply(TEAMS_MESSAGES_ROUTE,{body:{value:[MESSAGE]}});
  expect(await readAt(scope,t0)).toMatchObject({kind:"refreshed",failedReads:0});
  const before=(await rows(scope)).find(row=>row.source_object_id===CHANNEL_MESSAGE_ID)!;
  fake.reply(TEAMS_MESSAGES_ROUTE,{status:403,body:{error:{message:"private provider detail"}}});
  await readAt(scope,t0+interval);
  expect((await rows(scope)).find(row=>row.source_object_id===CHANNEL_MESSAGE_ID)).toEqual(before);
  fake.reply(TEAMS_MESSAGES_ROUTE,{body:{value:[]}});
  expect(await readAt(scope,t0+2*interval)).toMatchObject({kind:"refreshed",failedReads:0});
  expect((await rows(scope)).find(row=>row.source_object_id===CHANNEL_MESSAGE_ID)).toBeUndefined();
 },60_000);
 it("separates same-ID same-text messages across containers and preserves the refused one on later reads",async()=>{
  const {scope}=await connected();
  fake.reply(TEAMS_CHAT_MESSAGES_ROUTE,{body:{value:[MESSAGE]}});
  expect(await readAt(scope,t0)).toMatchObject({kind:"refreshed",failedReads:0});
  const before=(await rows(scope)).filter(row=>row.kind==="message");
  expect(before).toHaveLength(2);expect(new Set(before.map(row=>row.path)).size).toBe(2);
  const channel=before.find(row=>row.source_object_id===CHANNEL_MESSAGE_ID)!;
  const chat=before.find(row=>row.source_object_id===teamsMessageId("chat",CHAT.id,MESSAGE.id))!;
  expect(channel).toBeDefined();expect(chat).toBeDefined();
  fake.reply(TEAMS_MESSAGES_ROUTE,{status:403,body:{}});
  fake.reply(TEAMS_CHAT_MESSAGES_ROUTE,{body:{value:[{...MESSAGE,body:{contentType:"text",content:"Updated chat only"}}]}});
  await readAt(scope,t0+interval);
  const after=await rows(scope);expect(after).toHaveLength(6);
  expect(after.find(row=>row.source_object_id===CHANNEL_MESSAGE_ID)).toEqual(channel);
  const changed=after.find(row=>row.source_object_id===chat.source_object_id)!;
  expect(changed.id).toBe(chat.id);expect(changed.content_hash).not.toBe(chat.content_hash);
  const storage=await testObjectStorage();
  const original=await storage.open(`vaults/${scope.vaultId}/objects/${channel.content_hash}`);
  const edited=await storage.open(`vaults/${scope.vaultId}/objects/${changed.content_hash}`);
  expect(await new Response(original!.body).text()).toContain(MESSAGE.body.content);
  expect(await new Response(edited!.body).text()).toContain("Updated chat only");
  await readAt(scope,t0+2*interval);
  expect(await rows(scope)).toEqual(after);
 },60_000);
 it("protects a legacy connection before exporting, without guessing parents or adding duplicate files",async()=>{
  const {scope}=await connected();
  expect(await readAt(scope,t0)).toMatchObject({kind:"refreshed",failedReads:0});
  // Deliberately reproduce a saved bare legacy key in this isolated QA schema.
  await schema.query("update manifest_files set source_object_id=$1 where vault_id=$2 and source_type=$3 and source_object_id=$4",[MESSAGE.id,scope.vaultId,sourceType,CHANNEL_MESSAGE_ID]);
  const before=await rows(scope),calls=fake.calls.length;
  expect(await readAt(scope,t0+interval)).toMatchObject({kind:"refreshed",failedReads:1});
  expect(await rows(scope)).toEqual(before);expect(fake.calls).toHaveLength(calls);
 },60_000);
});

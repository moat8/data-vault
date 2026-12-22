import { describe, expect, it, vi } from "vitest";
import type {SourceSession} from "../src/modules/ingestion/source-session.js";
import {SourceRegistry} from "../src/modules/ingestion/source-registry.js";
import {InvalidExperimentalOff, SourceCatalog, catalogEntryOf} from "../src/modules/ingestion/source-catalog.js";
import type {ConfigService} from "../src/platform/config/config.service.js";
import {HttpResponseError, type HttpRequest, type HttpResponse} from "../src/modules/ingestion/transport.js";
import {teamsSource} from "../src/modules/ingestion/sources/teams/native-source.js";
import {TEAMS} from "../src/modules/ingestion/sources/teams/teams.js";
import {teamsExtractor} from "../src/modules/ingestion/sources/teams/extractor.js";
import {TeamsReadLimit} from "../src/modules/ingestion/sources/teams/teams-api.js";
import {missingGrantedScopes} from "../src/modules/ingestion/auth-kind.js";
import {teamsMessageId, isTeamsMessageId, TeamsLegacyIdentity} from "../src/modules/ingestion/sources/teams/identity.js";
import {stableIdToken} from "../src/modules/export/path-rules.js";
import {classifyTeamsError} from "../src/modules/ingestion/sources/teams/errors.js";
import {normalizeTeamsEntity} from "../src/modules/ingestion/sources/teams/normalizer.js";
import {TEAMS_TEST_ACCOUNT as ME, TEAMS_TEST_USER as USER, TEAMS_TEST_CHANNEL as CHANNEL, TEAMS_TEST_CHAT as CHAT, TEAMS_TEST_MESSAGE as MESSAGE, TEAMS_TEST_CHAT_MESSAGE as CHAT_MESSAGE, TEAMS_MESSAGES_ROUTE, TEAMS_CHAT_MESSAGES_ROUTE, teamsTestReply, type TeamsTestReply} from "./support/fake-teams.js";

const ORIGIN = "https://graph.microsoft.com";
const CHANNEL_MESSAGE_ID=teamsMessageId("channel",CHANNEL.id,MESSAGE.id);
const CHAT_MESSAGE_ID=teamsMessageId("chat",CHAT.id,CHAT_MESSAGE.id);
const CONTEXT = {config: {}, connectionId: "qa", cursor: undefined, mode: "full" as const, pathName: "Teams 1", providerAccountId: ME.id,
  storedFilePage: async()=>({files:[],next:undefined})};
function fixture(extra?: (url: URL) => TeamsTestReply | undefined) {
  const send = vi.fn(async (request: HttpRequest): Promise<HttpResponse> => {
    const url = new URL(request.url), reply = extra?.(url) ?? teamsTestReply(url.pathname);
    const body = JSON.stringify(reply.body);
    const response: HttpResponse = {status: reply.status ?? 200, headers: reply.headers ?? {}, body: new TextEncoder().encode(body), json: () => JSON.parse(body), text: () => body};
    if (response.status >= 400) throw new HttpResponseError(request, response);
    return response;
  });
  const incomplete = vi.fn(), controller = new AbortController();
  const session = {http: () => ({send}), signal: controller.signal, markIncomplete: incomplete} as unknown as SourceSession;
  return {session,send,incomplete,controller};
}
async function collect(session: SourceSession) {
  const entities = [];
  for await (const entity of teamsSource.extractor.enumerate!(session, CONTEXT)) entities.push(entity);
  return entities;
}

describe("native Teams contract", () => {
  it("serves the real Teams grant as read-only without hiding an added write permission", () => {
    const context = {hasOauthClient: () => true, publicOrigin: new URL("http://localhost:5197")};
    expect(catalogEntryOf(teamsSource, context).readOnly).toBe(true);
    const withWrite = {...teamsSource, authKind: {...TEAMS.authKind, scopes: [...TEAMS.authKind.scopes, "Chat.ReadWrite"]}};
    expect(catalogEntryOf(withWrite, context).readOnly).toBe(false);
  });
  it("accepts Graph-qualified permissions without identity-only scopes in Microsoft's token response", () => {
    const requested = TEAMS.authKind.scopes;
    const granted = requested.filter(scope => scope !== "offline_access")
      .map(scope => `https://graph.microsoft.com/${scope.toLowerCase()}`);
    expect(missingGrantedScopes(teamsSource.authKind, requested, granted)).toEqual([]);
  });
  it("still requires the channel-message permission in a Microsoft grant", () => {
    const requested = TEAMS.authKind.scopes;
    const granted = requested.filter(scope => scope !== "offline_access" && scope !== "ChannelMessage.Read.All");
    expect(missingGrantedScopes(teamsSource.authKind, requested, granted)).toEqual(["ChannelMessage.Read.All"]);
  });
  it("does not accept another resource's chat permission as a Graph permission", () => {
    const requested = TEAMS.authKind.scopes;
    const granted = requested.filter(scope => scope !== "offline_access" && scope !== "Chat.Read")
      .concat("https://outlook.office.com/Chat.Read");
    expect(missingGrantedScopes(teamsSource.authKind, requested, granted)).toEqual(["Chat.Read"]);
  });
  it("keeps OAuth, account identity and cadence, and is not experimental", async () => {
    expect(teamsSource.authKind).toEqual(TEAMS.authKind);
    expect(teamsSource).toMatchObject({sourceType: "teams", experimental: false, enumeration: {kind:"alwaysFull"}, prepare:"wholeConnection", selection:null, longReads:false, minReadInterval:{floorMs:21_600_000}});
    expect(teamsSource.display.accountNameInPaths).toBe(true);
    expect(() => new SourceRegistry().register(teamsSource)).not.toThrow();
    await expect(teamsSource.providerAccount(fixture().session)).resolves.toMatchObject({account:ME.id});
    expect(teamsSource.authKind).toMatchObject({oauthClient:{from:"config", key:"microsoft"}, scopes:TEAMS.authKind.scopes});
  });
  it("registers once without Python, and naming it in the OFF switch refuses the boot", () => {
    const boot = (off: string[]) => {
      const registry = new SourceRegistry();
      const catalog = new SourceCatalog({config:{converterSocketPath:"unused-teams-test-socket",fixtureSourceEnabled:false,vendoredSourcesEnabled:false,experimentalSourcesOff:off}} as unknown as ConfigService, registry);
      catalog.onModuleInit();
      return {registry, catalog};
    };
    const {registry, catalog} = boot([]);
    expect(registry.list().filter(source => source.sourceType === "teams")).toHaveLength(1);
    expect(catalog.vendoredSourceTypes).not.toContain("teams");
    expect(catalog.describe({hasOauthClient:()=>true,publicOrigin:new URL("https://vault.example")}).find(row=>row.sourceType==="teams")).toMatchObject({available:true,experimental:false});
    expect(() => boot(["teams"])).toThrow(InvalidExperimentalOff);
  });
});

describe("native Teams reader", () => {
  it("exports the same five kinds with container-scoped message IDs through read-only Graph calls", async () => {
    const f = fixture(), entities = await collect(f.session);
    expect(entities.map(e=>e.kind)).toEqual(["user","team","channel","message","chat","message"]);
    const message = entities.find(e=>e.stableId===CHANNEL_MESSAGE_ID)!;
    expect(normalizeTeamsEntity(message)[0]!.segments).toEqual(["teams",`Teams 1__${ME.id}`,"message",`${MESSAGE.body.content}__${stableIdToken(CHANNEL_MESSAGE_ID)}.md`]);
    const channel = entities.find(e=>e.kind==="channel")!;
    expect(channel.stableId).toContain("19:");
    expect(f.send.mock.calls.every(([r])=>r.method==="GET"&&new URL(r.url).origin===ORIGIN)).toBe(true);
    expect(f.send.mock.calls.some(([r])=>r.url.includes("/replies"))).toBe(false);
  });
  it("follows the nextLink for messages", async () => {
    const second = {...MESSAGE,id:"second"};
    const f = fixture(url=>url.pathname===TEAMS_MESSAGES_ROUTE ? {body:url.searchParams.has("$skiptoken") ? {value:[second]} : {value:[MESSAGE],"@odata.nextLink":ORIGIN+TEAMS_MESSAGES_ROUTE+"?$skiptoken=next"}} : undefined);
    expect((await collect(f.session)).filter(e=>e.kind==="message")).toHaveLength(3);
    expect(f.send.mock.calls.some(([r])=>r.url.includes("%24skiptoken=next")||r.url.includes("$skiptoken=next"))).toBe(true);
  });
  it("keeps the fork's fallback name and its fifty-code-point message preview",async()=>{
    const preview="😀".repeat(51);
    const f=fixture(url=>url.pathname==="/v1.0/users"?{body:{value:[{...USER,displayName:undefined,userPrincipalName:"not-a-new-filename@example.test"}]}}:
      url.pathname===TEAMS_MESSAGES_ROUTE?{body:{value:[{...MESSAGE,subject:null,body:{contentType:"text",content:preview}}]}}:undefined);
    const entities=await collect(f.session);
    expect(entities.find(entity=>entity.kind==="user")!.title).toBe("Unknown User");
    expect(entities.find(entity=>entity.stableId===CHANNEL_MESSAGE_ID)!.title).toBe("😀".repeat(50)+"...");
  });
  it.each(["/v1.0/users","/v1.0/me/joinedTeams","/v1.0/teams/team-hut8-0001/channels","/v1.0/me/chats"])("continues an empty page in %s", async path => {
    const f=fixture(url=>url.pathname===path&&!url.searchParams.has("$skiptoken")?{body:{value:[],"@odata.nextLink":ORIGIN+path+"?$skiptoken=next"}}:undefined);
    expect(await collect(f.session)).toHaveLength(6);
    expect(f.send.mock.calls.filter(([r])=>new URL(r.url).pathname===path)).toHaveLength(2);
  });
  it("explicitly selects the same user fields and removes attachment capability URLs", async ()=>{
    const f=fixture(url=>url.pathname===TEAMS_MESSAGES_ROUTE?{body:{value:[{...MESSAGE,attachments:[{id:"attachment",name:"notes.txt",contentUrl:"https://private.example/download?token=secret",thumbnailUrl:"https://private.example/thumb"}]}]}}:undefined);
    const values=await collect(f.session);
    const request=f.send.mock.calls.find(([r])=>new URL(r.url).pathname==="/v1.0/users")![0];
    expect(new URL(request.url).searchParams.get("$select")).toBe("id,displayName,userPrincipalName,mail,jobTitle,department,officeLocation");
    const bytes=normalizeTeamsEntity(values.find(value=>value.stableId===CHANNEL_MESSAGE_ID)!)[0]!.content!;
    const rendered=new TextDecoder().decode(bytes);
    expect(rendered).toContain("notes.txt");expect(rendered).not.toContain("private.example");expect(rendered).not.toContain("token=secret");
  });
  it.each(["https://attacker.example/v1.0/me","https://graph.microsoft.com/v1.0/users?$skiptoken=other","https://user:secret@graph.microsoft.com"+TEAMS_MESSAGES_ROUTE])("rejects a continuation outside its original collection: %s", async next => {
    const f = fixture(url=>url.pathname===TEAMS_MESSAGES_ROUTE ? {body:{value:[MESSAGE],"@odata.nextLink":next}} : undefined);
    const iterator=teamsSource.extractor.enumerate!(f.session,CONTEXT)[Symbol.asyncIterator]();
    let skipped=0;const values=[];
    for (;;) {try {const step=await iterator.next();if(step.done)break;values.push(step.value);}catch{skipped++;}}
    expect(skipped).toBe(1);expect(f.incomplete).toHaveBeenCalled();
    expect(values.some(e=>e.stableId===CHAT_MESSAGE_ID)).toBe(true);
    expect(f.send.mock.calls.every(([r])=>new URL(r.url).origin===ORIGIN)).toBe(true);
  });
  it("stops a pagination cycle without looping or calling a different host", async () => {
    const next=ORIGIN+TEAMS_MESSAGES_ROUTE+"?$skiptoken=loop";
    const f=fixture(url=>url.pathname===TEAMS_MESSAGES_ROUTE ? {body:{value:[],"@odata.nextLink":next}} : undefined);
    const iterator=teamsSource.extractor.enumerate!(f.session,CONTEXT)[Symbol.asyncIterator]();let skips=0;
    for(;;){try{if((await iterator.next()).done)break;}catch{skips++;}}
    expect(skips).toBe(1);expect(f.incomplete).toHaveBeenCalled();
    expect(f.send.mock.calls.filter(([r])=>new URL(r.url).pathname===TEAMS_MESSAGES_ROUTE)).toHaveLength(2);
  });
  it.each([401,429,503])("keeps HTTP %s read-wide, without leaking provider error text", async status=>{
    const f=fixture(url=>url.pathname===TEAMS_MESSAGES_ROUTE ? {status,body:{error:{message:"DO_NOT_LEAK"}},headers:{"retry-after":"7"}} : undefined);
    const error=await collect(f.session).catch(e=>e);
    expect(classifyTeamsError(error)).toMatchObject({kind:status===401?"credentialStale":status===429?"throttled":"retry"});
    expect(JSON.stringify(classifyTeamsError(error))).not.toContain("DO_NOT_LEAK");
    if(status===429)expect(classifyTeamsError(error)).toMatchObject({retryAfterMs:7000});
  });
  it.each([403,404])("marks a refused container HTTP %s incomplete and continues other chats", async status=>{
    const f=fixture(url=>url.pathname===TEAMS_MESSAGES_ROUTE ? {status,body:{}} : undefined);
    const iterator=teamsSource.extractor.enumerate!(f.session,CONTEXT)[Symbol.asyncIterator]();const ids=[];let skipped=0;
    for(;;){try{const step=await iterator.next();if(step.done)break;ids.push(step.value.stableId);}catch{skipped++;}}
    expect(skipped).toBe(1);expect(f.incomplete).toHaveBeenCalled();expect(ids).toContain(CHAT_MESSAGE_ID);
  });
  it("keeps channel and chat messages with the same provider ID as different objects", async ()=>{
    const f=fixture(url=>url.pathname===TEAMS_CHAT_MESSAGES_ROUTE ? {body:{value:[{...CHAT_MESSAGE,id:MESSAGE.id}]}} : undefined);
    const messages=(await collect(f.session)).filter(entity=>entity.kind==="message");
    expect(messages).toHaveLength(2);
    expect(new Set(messages.map(entity=>entity.stableId)).size).toBe(2);
    expect(messages.map(entity=>entity.body)).toEqual([MESSAGE.body.content,CHAT_MESSAGE.body.content]);
  });
  it("keeps identical message bodies and IDs in two different chats as separate files",async()=>{
    const other={...CHAT,id:"19:other-chat@thread.v2"};
    const routes=new Set([TEAMS_CHAT_MESSAGES_ROUTE,`/v1.0/chats/${encodeURIComponent(other.id)}/messages`]);
    const f=fixture(url=>url.pathname==="/v1.0/me/chats"?{body:{value:[CHAT,other]}}:
      routes.has(url.pathname)?{body:{value:[CHAT_MESSAGE]}}:undefined);
    const messages=(await collect(f.session)).filter(entity=>entity.kind==="message"&&entity.raw.parents.length===1);
    expect(messages).toHaveLength(2);
    expect(new Set(messages.map(entity=>entity.stableId)).size).toBe(2);
    expect(new Set(messages.map(entity=>normalizeTeamsEntity(entity)[0]!.segments.join("/"))).size).toBe(2);
  });
  it("deduplicates repeated messages only inside their own container",async()=>{
    const f=fixture(url=>url.pathname===TEAMS_MESSAGES_ROUTE?{body:{value:[MESSAGE,MESSAGE]}}:undefined);
    const messages=(await collect(f.session)).filter(entity=>entity.kind==="message");
    expect(messages).toHaveLength(2);
    expect(messages.filter(entity=>entity.stableId===CHANNEL_MESSAGE_ID)).toHaveLength(1);
  });
  it("uses an unambiguous canonical tuple for message routing",()=>{
    const first=teamsMessageId("chat","a~b","c"),second=teamsMessageId("chat","a","b~c");
    expect(first).not.toBe(second);
    expect(first).not.toBe(teamsMessageId("channel","a~b","c"));
    expect(isTeamsMessageId(first)).toBe(true);
    expect(isTeamsMessageId(MESSAGE.id)).toBe(false);
    expect(isTeamsMessageId('teams-message-v1:["chat","a",""]')).toBe(false);
    expect(isTeamsMessageId('teams-message-v1:["chat","a","b","extra"]')).toBe(false);
    const longContainer="19:"+"a".repeat(200)+"@thread.v2";
    expect(stableIdToken(teamsMessageId("chat",longContainer,MESSAGE.id))).toContain(MESSAGE.id);
  });
  it("does not guess ownership or start a provider read when legacy messages are saved",async()=>{
    const f=fixture();
    const storedFilePage=vi.fn(async()=>({files:[{sourceObjectId:MESSAGE.id,kind:"message",path:"unchanged.md",contentHash:"saved",sourceVersion:null,unretrievableCode:null,sizeBytes:10}],next:undefined}));
    const iterator=teamsSource.extractor.enumerate!(f.session,{...CONTEXT,storedFilePage})[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toBeInstanceOf(TeamsLegacyIdentity);
    expect(f.send).not.toHaveBeenCalled();
    expect(storedFilePage).toHaveBeenCalledWith({kinds:["message"],limit:512});
  });
  it("checks every saved-identity page before writing any native entities",async()=>{
    const f=fixture();
    const storedFilePage=vi.fn().mockResolvedValueOnce({files:[],next:"next"}).mockResolvedValueOnce({files:[{sourceObjectId:MESSAGE.id}],next:undefined});
    await expect(teamsSource.extractor.enumerate!(f.session,{...CONTEXT,storedFilePage})[Symbol.asyncIterator]().next()).rejects.toBeInstanceOf(TeamsLegacyIdentity);
    expect(storedFilePage).toHaveBeenLastCalledWith({kinds:["message"],limit:512,after:"next"});
    expect(f.send).not.toHaveBeenCalled();
  });
  it("refuses missing IDs and invalid dates without silently completing a listing", async ()=>{
    for(const changed of [{...MESSAGE,id:""},{...MESSAGE,createdDateTime:"not-a-date"}]){
      const f=fixture(url=>url.pathname===TEAMS_MESSAGES_ROUTE ? {body:{value:[changed]}} : undefined);
      const iterator=teamsSource.extractor.enumerate!(f.session,CONTEXT)[Symbol.asyncIterator]();let skips=0;
      for(;;){try{if((await iterator.next()).done)break;}catch{skips++;}}
      expect(skips).toBe(1);expect(f.incomplete).toHaveBeenCalled();
    }
  });
  it("keeps the immutable account identity and enforces its cooperative read deadline", async ()=>{
    const wrong=fixture(url=>url.pathname==="/v1.0/me"?{body:{id:"other-account"}}:undefined);
    await expect(collect(wrong.session)).rejects.toThrow("different account");
    const f=fixture();let clock=0;
    const extractor=teamsExtractor(ORIGIN,()=>{clock+=2*60*60*1000;return clock;});
    await expect(extractor.enumerate!(f.session,CONTEXT)[Symbol.asyncIterator]().next()).rejects.toBeInstanceOf(TeamsReadLimit);
    expect(f.send).not.toHaveBeenCalled();
  });
  it("honours cancellation before a request", async ()=>{
    const f=fixture();f.controller.abort();await expect(collect(f.session)).rejects.toThrow();expect(f.send).not.toHaveBeenCalled();
  });
});

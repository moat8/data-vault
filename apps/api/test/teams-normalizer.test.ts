import {describe,expect,it} from "vitest";
import {Exporter} from "../src/modules/export/exporter.js";
import {teamsSource} from "../src/modules/ingestion/sources/teams/native-source.js";
import {teamsEntity, type TeamsRaw} from "../src/modules/ingestion/sources/teams/raw.js";
import {renderTeamsEntity} from "../src/modules/ingestion/sources/teams/normalizer.js";
import {expectGoldenFile} from "./support/golden.js";
import {TEAMS_TEST_ACCOUNT as ME,TEAMS_TEST_MESSAGE as MESSAGE} from "./support/fake-teams.js";

const raw: TeamsRaw = {account:ME.id,connectionName:"Teams 1",kind:"message",parents:[{id:"team-hut8-0001",title:"Hut 8"},{id:"19:bombe@thread.tacv2",title:"Bombe Analysis"}],
 item:{id:MESSAGE.id,title:MESSAGE.body.content,createdAt:"2025-02-01T10:00:00.000Z",updatedAt:"2025-02-01T10:05:00.000Z",url:"https://teams.microsoft.com/",body:MESSAGE.body.content,media:"text",fields:{from:MESSAGE.from,messageType:"message",mentions:[],attachments:[],reactions:[]}}};

describe("Teams native files",()=>{
 it("renders a message through the real Exporter with a container-scoped file identity",()=>{
   expectGoldenFile("message",teamsSource,teamsEntity(raw));
 });
 it("renders provider HTML inertly, including embedded fences and hostile titles",()=>{
   const body="```\n<script>doNotRun()</script>\n```";
   const entity=teamsEntity({...raw,item:{...raw.item,title:"<script>*title*\nnext",body,media:"html"}});
   const text=renderTeamsEntity(entity);
   expect(text).toContain("````html\n"+body+"\n````");
   expect(text).toContain("# \\<script\\>\\*title\\* next");
 });
 it("keeps real Graph IDs in the routing identity while exporting a Windows-safe path",()=>{
   const entity=teamsEntity({...raw,kind:"channel",item:{id:"19:bombe@thread.tacv2",title:"General / work",fields:{}}});
   const file=new Exporter().export(entity,teamsSource.normalizer)[0]!;
   expect(file.object.sourceObjectId).toBe(entity.stableId);
   expect(file.object.path).not.toContain(":");
   expect(file.object.path).toMatch(/^teams\/Teams 1__/);
 });
 it("does not reorder metadata nondeterministically",()=>{
   const first=teamsEntity({...raw,item:{...raw.item,fields:{b:0,a:false}}});
   const second=teamsEntity({...raw,item:{...raw.item,fields:{a:false,b:0}}});
   expect(renderTeamsEntity(first)).toBe(renderTeamsEntity(second));
   expect(renderTeamsEntity(first)).toContain('"a": false');
 });
});

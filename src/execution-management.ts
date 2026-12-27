import {and,desc,eq,inArray,lt} from "drizzle-orm";
import {mysqlTable,bigint,varchar,json,boolean,int} from "drizzle-orm/mysql-core";
import type {drizzle} from "drizzle-orm/mysql2";
import {Type,type Static} from "typebox";
import {Check} from "typebox/value";
import {ExecutionComponentSchema} from "../contracts/automation-assets.js";
import {validateTemplate} from "../domain/execution-template.js";
import {MudError} from "../domain/errors.js";
import {IdSchema as id} from "../contracts/ids.js";
import type {Subject} from "../contracts/index.js";
import type {SecretRecord} from "../domain/wecom.js";
import {digest,type InstallRecords} from "../application/wecom-install-records.js";
import type {StemTerminals} from "../infrastructure/stem-terminals.js";
import type {AutomationAssets} from "../application/automation-assets.js";
import type {createRecipientSnapshot} from "../application/bound-customer.js";
const key=(s:string)=>bigint(s,{mode:"bigint"}).notNull();
const tasks=mysqlTable("mint_tasks",{
 taskId:key("task_id").primaryKey(),tenantId:key("tenant_id"),ownerId:key("owner_id"),
 requestId:varchar("request_id",{length:64}).notNull(),requestDigest:varchar("request_digest",{length:64}).notNull(),
 createdAt:key("created_at")
});
const todos=mysqlTable("mint_account_todos",{
 todoId:key("todo_id").primaryKey(),taskId:key("task_id"),accountId:key("account_id"),
 snapshot:json("snapshot").$type<SecretRecord>().notNull(),registeredAt:key("registered_at")
});
const lines=mysqlTable("mint_targets",{
 lineId:key("line_id").primaryKey(),todoId:key("todo_id"),executionId:bigint("execution_id",{mode:"bigint"}),
 completed:boolean("completed").notNull(),sendStatus:varchar("send_status",{length:16}).notNull(),
 handoffVersion:int("handoff_version").notNull(),sendVersion:int("send_version").notNull()
});
const name=Type.String({minLength:1,maxLength:191}),version=Type.Integer({minimum:1});
export const Template=Type.Object({templateId:id,templateVersion:version,name,actionId:id,actionVersion:version,
 manifestDigest:Type.String({minLength:32,maxLength:128}),components:Type.Array(ExecutionComponentSchema,{minItems:2,maxItems:12})});
const Snapshot=Type.Object({tenantId:id,terminalId:id,instanceId:id,channelAppId:id,accountId:id,
 bindingVersion:version,taskId:id,todoId:id,ownerWorkspaceId:id,ownerUserId:id,actorUserId:id,
 listVersion:Type.Literal(1),template:Template,targets:Type.Array(Type.Object({targetLineId:id,targetId:id,
 recipientRef:name,name,text:Type.String({minLength:1,maxLength:1000})}),{minItems:1,maxItems:32})});
const Registered=Type.Object({todoId:id,items:Type.Array(Type.Object({targetLineId:id,executionId:id}))});
export const ExecutionEvent=Type.Object({
 eventId:Type.String({minLength:1,maxLength:64}),tenantId:id,taskId:id,todoId:id,targetLineId:id,executionId:id,attemptId:id,
 fact:Type.Union([Type.Literal("handoff"),Type.Literal("send")]),version,
 status:Type.Union(["completed","sent","not_sent","unknown","failed"].map(v=>Type.Literal(v))),
 occurredAt: Type.String({format:"date-time"})},{additionalProperties:false});
type Event=Static<typeof ExecutionEvent>;
type Registration=Static<typeof Snapshot>;
export const CreateTaskSchema=Type.Object({
 accountId:id, templateId:id, templateVersion:version,
 targetIds:Type.Array(id,{minItems:1,maxItems:32,uniqueItems:true}),
 text:Type.String({minLength:1,maxLength:1000}),requestId:Type.String({format:"uuid"})
},{additionalProperties:false});
export type Input=Static<typeof CreateTaskSchema>;
export function validateRegistration(s:Registration,r:unknown){
 if(!Check(Registered,r)||r.todoId!==s.todoId||r.items.length!==s.targets.length||
 new Set(r.items.map(x=>x.executionId)).size!==s.targets.length||
 !s.targets.every(x=>r.items.some(y=>y.targetLineId===x.targetLineId)))throw new MudError("UNAVAILABLE");
 return r.items;
}
export function project(row:Pick<typeof lines.$inferSelect,"completed"|"sendStatus"|"handoffVersion"|"sendVersion">,e:Event){
 if(e.fact==="handoff"){
  if(e.status!=="completed"&&e.status!=="failed")throw new MudError("INVALID_INPUT");
  const completed=e.status==="completed";
  if(e.version===row.handoffVersion&&completed!==row.completed)throw new MudError("CONFLICT");
  if(e.version<=row.handoffVersion)return row;
  return {...row,completed:row.completed||completed,handoffVersion:e.version};
 }
 if(!["sent","not_sent","unknown"].includes(e.status))throw new MudError("INVALID_INPUT");
 if(e.version===row.sendVersion&&row.sendStatus!==e.status)throw new MudError("CONFLICT");
 return e.version>row.sendVersion?{...row,sendVersion:e.version,sendStatus:e.status}:row;
}
export function handoffStatus(row:{completed:boolean;handoffVersion:number}){
 return row.completed?"completed":row.handoffVersion>0?"failed":"queued";
}
const owned=({tenantId,userId}:Subject)=>and(eq(tasks.tenantId,BigInt(tenantId)),eq(tasks.ownerId,BigInt(userId)));
const purpose=(todoId:bigint)=>"mint:todo:"+todoId;
export function createManagement(d:{
 db:Pick<ReturnType<typeof drizzle>, 'select'|'transaction'>;records:InstallRecords;next:()=>Promise<string>;
 stem:StemTerminals;assets: AutomationAssets;recipients:ReturnType<typeof createRecipientSnapshot>;
}){
 const {db,records,next,stem,assets}=d;
 const open=(r:typeof todos.$inferSelect)=>records.openRecord<Registration>(r.snapshot,purpose(r.todoId),Snapshot);
 async function dispatch(row:typeof todos.$inferSelect){
  if(row.registeredAt!==0n)return;
  const snap=await open(row);
  const items=validateRegistration(snap,await stem.executions("register",snap));
  await db.transaction(async tx=>{
   const persisted=await tx.select().from(lines).where(eq(lines.todoId,row.todoId)).for("update");
   for(const entry of items){
    const line=persisted.find(l=>String(l.lineId)===entry.targetLineId);
    if(!line||line.executionId!==null&&String(line.executionId)!==entry.executionId)throw new MudError("CONFLICT");
    if(line.executionId===null)await tx.update(lines).set({executionId:BigInt(entry.executionId)}).where(eq(lines.lineId,line.lineId));
   }
   await tx.update(todos).set({registeredAt:BigInt(Date.now())}).where(eq(todos.todoId,row.todoId));
  });
 }
 async function publish(actor:Subject,input:Input,scope:Parameters<typeof d.recipients>[0]&{channelAppId:string}){
  const {templateId,templateVersion,accountId,text,targetIds,requestId}=input;
  if(!text.trim()||accountId!==scope.accountId||!scope.terminalId) throw new MudError("INVALID_INPUT");
  const requestDigest=digest(JSON.stringify([templateId,templateVersion,accountId,text,targetIds]));
  async function existing(){
   const [row]=await db.select({todo:todos,hash:tasks.requestDigest}).from(tasks).innerJoin(todos,eq(tasks.taskId,todos.taskId))
    .where(and(owned(actor),eq(tasks.requestId,requestId))).limit(1);
   if(row&&row.hash!==requestDigest)throw new MudError("CONFLICT");
   return row?.todo;
  }
  let row=await existing();
  if(!row){
   const a=await assets.resolve(actor,templateId,templateVersion);
   validateTemplate(a.definition,false);
   const recipients=await d.recipients(scope,targetIds);
   const taskId=await next(),todoId=await next();
   const targets=await Promise.all(recipients.map(async r=>({...r,targetLineId:await next(),text})));
   const template={templateId,templateVersion,name:a.name,actionId:a.actionId,actionVersion:a.actionVersion,
    manifestDigest:a.manifestDigest,components:a.definition.components};
   const snapshot={...scope,taskId,todoId,ownerWorkspaceId:actor.tenantId,actorUserId:actor.userId,
    listVersion:1,template,targets};
   if(!Check(Snapshot,snapshot))throw new MudError("INCOMPATIBLE");
   const todo={taskId:BigInt(taskId),todoId:BigInt(todoId),accountId:BigInt(accountId),registeredAt:0n,
    snapshot:await records.seal(purpose(BigInt(todoId)),snapshot,0)};
   try{
    await db.transaction(async tx=>{
     await tx.insert(tasks).values({taskId:todo.taskId,tenantId:BigInt(actor.tenantId),ownerId:BigInt(actor.userId),
       requestId,requestDigest,createdAt:BigInt(Date.now())});
     await tx.insert(todos).values(todo);
     await tx.insert(lines).values(targets.map(t=>({lineId:BigInt(t.targetLineId),todoId:todo.todoId,
       completed:false,sendStatus:"unknown",handoffVersion:0,sendVersion:0})));
    });
    row=todo;
   }catch(error){row=await existing();if(!row)throw error;}
  }
  // The durable outbox accepts retries without creating another task or target.
  try{await dispatch(row);}catch{throw new MudError("RESULT_UNKNOWN");}
  return {taskId:String(row.taskId),todoId:String(row.todoId)};
 }
 async function receive(e:Event){
  return db.transaction(async tx=>{
   const [r]=await tx.select({line:lines}).from(lines).innerJoin(todos,eq(todos.todoId,lines.todoId))
    .innerJoin(tasks,eq(tasks.taskId,todos.taskId)).where(and(eq(lines.lineId,BigInt(e.targetLineId)),
    eq(todos.todoId,BigInt(e.todoId)),eq(tasks.taskId,BigInt(e.taskId)),eq(tasks.tenantId,BigInt(e.tenantId)))).for("update");
   if(!r||r.line.executionId!==BigInt(e.executionId))throw new MudError("CONFLICT");
   const {completed,sendStatus,sendVersion,handoffVersion}=project(r.line,e);
   await tx.update(lines).set({completed,sendStatus,sendVersion,handoffVersion}).where(eq(lines.lineId,r.line.lineId));
   return {eventId:e.eventId};
  });
 }
 async function list(actor:Subject,cursor?:string,taskId?:string){
  const rows=await db.select({createdAt:tasks.createdAt,todo:todos}).from(tasks).innerJoin(todos,eq(tasks.taskId,todos.taskId))
   .where(and(owned(actor),cursor?lt(tasks.taskId,BigInt(cursor)):undefined,taskId?eq(tasks.taskId,BigInt(taskId)):undefined))
   .orderBy(desc(tasks.taskId)).limit(21);
  const page=rows.slice(0,20);
  const facts=page.length?await db.select().from(lines).where(inArray(lines.todoId,page.map(r=>r.todo.todoId))):[];
  const items=await Promise.all(page.map(async ({createdAt,todo})=>{
   const s=await open(todo);
   const results=s.targets.map(({name,targetId,targetLineId})=>{
    const l=facts.find(f=>String(f.lineId)===targetLineId);
    if(!l)throw new MudError("UNAVAILABLE");
    return {name,targetId,status:handoffStatus(l),sendStatus:l.sendStatus};
   });
   const completedCount=results.filter(x=>x.status==="completed").length;
   return {taskId:s.taskId,accountId:s.accountId,templateId:s.template.templateId,
    templateVersion:s.template.templateVersion,templateName:s.template.name,createdAt:new Date(Number(createdAt)).toISOString(),
    targetCount:results.length,completedCount,status:completedCount===results.length?"completed":results.some(x=>x.status==="failed")?"needs_attention":completedCount?"running":"queued",
    ...(taskId&&{items:results})};
  }));
  return {items,...(rows.length>20&&{nextCursor:items.at(-1)!.taskId})};
 }
 let running=false;
 async function recover(){
   if(running)return;
   running=true;
   try{
    const rows=await db.select().from(todos).where(eq(todos.registeredAt,0n)).orderBy(todos.todoId).limit(16);
    for(const row of rows)await dispatch(row).catch(()=>undefined);
   }finally{running=false;}
 }
 return {publish,receive,list,recover,assets,recipients:d.recipients};
}
export type Management=ReturnType<typeof createManagement>;

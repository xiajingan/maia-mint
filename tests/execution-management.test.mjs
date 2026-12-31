import {test,expect} from 'vitest';
import {Check} from "typebox/value";
import {Template,handoffStatus,project, validateRegistration} from '../src/mint/execution-management.js';
const pending={completed:false,sendStatus:"unknown",handoffVersion:0,sendVersion:0};
test("发送与交接可乱序，重放不回退，不把 Enter 当业务完成",()=>{
 const sent=project(pending,{fact:"send",version:2,status:"sent"});
 expect(sent.completed).toBe(false);
 const done=project(sent,{fact:"handoff",version:1,status:"completed"});
 expect(done).toMatchObject({completed:true,sendStatus:"sent"});
 expect(project(done,{fact:"send",version:1,status:"unknown"})).toEqual(done);
 expect(project(done,{fact:"handoff",version:1,status:"completed"})).toEqual(done);
 expect(()=>project(done,{fact:"send",version:2,status:"not_sent"})).toThrow();
 expect(project(pending,{fact:"handoff",version:1,status:"completed"}).sendStatus).toBe("unknown");
});
test("失败的交接显示需关注且不计完成，后续成功才计入",()=>{
 expect(handoffStatus(pending)).toBe("not_started");
 const failed=project(pending,{fact:"handoff",version:1,status:"failed"});
 expect(handoffStatus(failed)).toBe("failed");
 expect(handoffStatus(project(failed,{fact:"handoff",version:2,status:"completed"}))).toBe("completed");
});
test("A/B/C/D 必须一一对应，缺失或重复不得切成已分配",()=>{
 const rows=["1","2","3","4"].map((targetLineId,i)=>({targetLineId,executionId:String(8+i)}));
 const check=items=>validateRegistration({todoId:"6",targets:rows},{todoId:"6",items});
 expect(()=>check(rows)).not.toThrow();
 expect(()=>check(rows.slice(1))).toThrow();
 expect(()=>check([rows[0],...rows.slice(0,3)])).toThrow();
 expect(()=>check(rows.map(r=>({...r,executionId:"8"})))).toThrow();
});
test("账号待办快照保留表单配置并禁止 URL",()=>{
 const item=(type)=>({type,id:type,label:type,version:1});
 const snapshot={templateId:"100",templateVersion:1,name:"Chat",actionId:"350",actionVersion:1,
  manifestDigest:"a".repeat(64),components:[item("contact"),item("text"),{...item("input"),required:true},
   item("checkbox"),{...item("button"),action:"validate"}]};
 expect(Check(Template,snapshot)).toBe(true);
 snapshot.components[4].url="https://example.invalid";
 expect(Check(Template,snapshot)).toBe(false);
});

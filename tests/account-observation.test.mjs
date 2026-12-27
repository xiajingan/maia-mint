import { test, expect, vi } from "vitest";
import Fastify from "fastify";
import { registerAccountTasks } from "../src/mint/account-routes.js";

test("only opted-in TEST polls record bounded state, never the credentials or arbitrary headers", async () => {
  const app = Fastify();
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const execution = async () => ({
    account: {state:"bound",accountId:"125",memberId:"private-person",connection:"online"},
    currentTask:null,
    currentBinding:{operationId:"900",stage:"login_completed",authorization:"form",validUntil:Date.now()+10000,
      template:{templateId:"33",templateVersion:1,components:[
        {id:"code",type:"input",version:1,label:"绑定码",reloginLabel:"重新核验",required:true},
        {id:"submit",type:"button",version:1,label:"提交",action:"bind"}
      ]}}
  });
  registerAccountTasks(app, () => ({execution}), { onRequest:async () => {} });
  const poll = (rendered, path="/account") => app.inject({
    method:"POST",url:"/api/stem/v2/h5/execution",payload:{context:"a".repeat(64),includeInternal:true},
    headers:{"x-maia-wecom-page":path,"x-maia-h5-rendered":rendered,cookie:"__Secure-maia-wecom-account="+"d".repeat(64)}
  });
  try {
    vi.stubEnv("MAIA_TEST_H5_OBSERVE_UNTIL",String(Date.now()+30000));
    vi.stubEnv("MAIA_TEST_TERMINALS","0");
    expect((await poll("account")).headers["x-maia-h5-observe"]).toBeUndefined();
    expect(info).not.toHaveBeenCalled();
    vi.stubEnv("MAIA_TEST_TERMINALS","1");
    const response = await poll("entry.queued","/account/exec/");
    expect(response.statusCode).toBe(200);
    expect(response.headers["x-maia-h5-observe"]).toBe("1");
    await poll("never-log-this");
    vi.stubEnv("MAIA_TEST_H5_OBSERVE_UNTIL","1");
    expect((await poll("account")).headers["x-maia-h5-observe"]).toBeUndefined();
    const base = {event:"h5.poll",at:expect.any(Number),round:"900",status:200,stage:"login_completed.form"};
    expect(info.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      {...base,host:"sidebar",rendered:"entry.queued"},
      {...base,host:"workbench",rendered:"unknown"},
    ]);
  } finally {
    info.mockRestore();
    vi.unstubAllEnvs();
    await app.close();
  }
});

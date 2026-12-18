#!/usr/bin/env node
import{ln}from"./chunks/opencode-companion-9kct5rsq.mjs";import{f,On,ce,j}from"./chunks/opencode-companion-49tp4b24.mjs";import{We}from"./chunks/opencode-companion-2p7em4j1.mjs";import r from"node:process";var a=r.argv[2],o=(e)=>f(e)&&e?.status!=="waiting-input"&&!!e?.pid&&!We(e.pid);async function d(){if(a!=="SessionEnd")return;let e=await ln(),t=j(e).filter(o);if(t.length===0)return;let{healJobs:s}=await import("./chunks/auto-heal-492thsyt.mjs");await s(e,t).catch(()=>{return});for(let n of j(e).filter(o))On(e,{id:n.id,status:"failed",phase:"failed",completedAt:new Date().toISOString(),errorMessage:"Session ended while job was running"},(i)=>o(i&&ce(i)))}d().catch(()=>r.exit(0));

//# debugId=153353A1A1550FBD64756E2164756E21
//# sourceMappingURL=session-lifecycle-hook.mjs.map

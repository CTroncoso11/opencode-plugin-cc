#!/usr/bin/env node
import{Un}from"./chunks/opencode-companion-d52bsg5w.mjs";import{Ne,de,Fr}from"./chunks/opencode-companion-1y598749.mjs";import{A,lo}from"./chunks/opencode-companion-ean6gvpc.mjs";import{Lt}from"./chunks/opencode-companion-ws73ghdf.mjs";import r from"node:process";var n=r.argv[2],o=(e)=>A(e)&&e?.status!=="waiting-input"&&!!e?.pid&&!Lt(e.pid);async function a(){if(n!=="SessionEnd")return;let e=await Un(),t=de(e).filter(o);if(t.length===0)return;await Fr(e,t).catch(()=>{return});for(let s of de(e).filter(o))lo(e,{id:s.id,status:"failed",phase:"failed",completedAt:new Date().toISOString(),errorMessage:"Session ended while job was running"},(i)=>o(i&&Ne(i)))}a().catch(()=>r.exit(0));

//# debugId=A287C7F2F3DDB21764756E2164756E21

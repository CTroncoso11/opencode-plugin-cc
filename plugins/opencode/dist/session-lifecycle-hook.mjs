#!/usr/bin/env node
import{Nn}from"./chunks/opencode-companion-xbbh1114.mjs";import{De,de,_r}from"./chunks/opencode-companion-mydps8w4.mjs";import{C,oo}from"./chunks/opencode-companion-1kaenzgt.mjs";import{Nt}from"./chunks/opencode-companion-v4mhrby9.mjs";import r from"node:process";var n=r.argv[2],o=(e)=>C(e)&&e?.status!=="waiting-input"&&!!e?.pid&&!Nt(e.pid);async function a(){if(n!=="SessionEnd")return;let e=await Nn(),t=de(e).filter(o);if(t.length===0)return;await _r(e,t).catch(()=>{return});for(let s of de(e).filter(o))oo(e,{id:s.id,status:"failed",phase:"failed",completedAt:new Date().toISOString(),errorMessage:"Session ended while job was running"},(i)=>o(i&&De(i)))}a().catch(()=>r.exit(0));

//# debugId=994C36D7C513574F64756E2164756E21

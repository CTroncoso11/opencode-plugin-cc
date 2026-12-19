#!/usr/bin/env node
import{vf,Uc,ES}from"./chunks/opencode-companion-j9tte8wd.mjs";import{Jc}from"./chunks/opencode-companion-2r4bxrg1.mjs";import{n,Je,l,qt,h}from"./chunks/opencode-companion-g7tn7jdg.mjs";import m from"node:process";var[e,...t]=m.argv.slice(2);async function s(){if(!Uc(e))throw l(`Unknown subcommand "${e??""}". Available: ${vf.join(", ")}.`);return Jc(e),ES(e,t)}function i(o){m.exitCode=o,setTimeout(()=>m.exit(o),1000).unref()}s().then(i,(o)=>{console.error(`opencode-companion ${e??""}: ${qt(h(o))}`);let r=o instanceof Je?o.exitCode:n.FAILED;i(r)});

//# debugId=E3DAF6E44AB31DC764756E2164756E21

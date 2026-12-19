#!/usr/bin/env node
import{Ff,Gc,$S}from"./chunks/opencode-companion-5zwc50tq.mjs";import{Vc}from"./chunks/opencode-companion-4hxxqnn5.mjs";import{n,je,l,Vt,h}from"./chunks/opencode-companion-5fwxndeb.mjs";import m from"node:process";var[e,...t]=m.argv.slice(2);async function s(){if(!Gc(e))throw l(`Unknown subcommand "${e??""}". Available: ${Ff.join(", ")}.`);return Vc(e),$S(e,t)}function i(o){m.exitCode=o,setTimeout(()=>m.exit(o),1000).unref()}s().then(i,(o)=>{console.error(`opencode-companion ${e??""}: ${Vt(h(o))}`);let r=o instanceof je?o.exitCode:n.FAILED;i(r)});

//# debugId=5BC3E215BAF1535E64756E2164756E21

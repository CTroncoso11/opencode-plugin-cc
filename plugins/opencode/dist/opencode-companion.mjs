#!/usr/bin/env node
import{Mf,Sl,bx}from"./chunks/opencode-companion-449ngz05.mjs";import{xl}from"./chunks/opencode-companion-7hkbk5e5.mjs";import{n,Jt,m,rn,M}from"./chunks/opencode-companion-8c9sqygb.mjs";import i from"node:process";var[e,...s]=i.argv.slice(2);async function a(){if(!Sl(e))throw m(`Unknown subcommand "${e??""}". Available: ${Mf.join(", ")}.`);return xl(e),bx(e,s)}function r(o){i.exitCode=o,setTimeout(()=>i.exit(o),1000).unref()}a().then(r,(o)=>{console.error(`opencode-companion ${e??""}: ${rn(M(o))}`);let t=o instanceof Jt?o.exitCode:n.FAILED;r(t)});

//# debugId=CBF9A7BB97BE94E864756E2164756E21

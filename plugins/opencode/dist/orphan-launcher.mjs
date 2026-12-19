import{rl}from"./chunks/opencode-companion-ws73ghdf.mjs";import{h}from"./chunks/opencode-companion-5fwxndeb.mjs";import{s,te,O}from"./chunks/opencode-companion-q996yhg3.mjs";function t(e){let r=JSON.parse(e??""),n=O(r,"cmd"),c=s(r)?r.args:void 0;if(n===void 0||!te(c))throw Error("The launcher spec needs cmd and args.");return{cmd:n,args:c,cwd:O(r,"cwd"),logFile:O(r,"logFile")}}function i(e){process.stderr.write(`${h(e)}
`),process.exit(1)}try{let{cmd:e,args:r,cwd:n,logFile:c}=t(process.argv[2]),o=rl(e,r,{cwd:n,logFile:c});if(o.once("error",i),o.pid)process.stdout.write(`${o.pid}
`),process.exit(0)}catch(e){i(e)}

//# debugId=52015833D29D58CF64756E2164756E21

import{Zc}from"./chunks/opencode-companion-v4mhrby9.mjs";import{h}from"./chunks/opencode-companion-g7tn7jdg.mjs";import{s,ee,O}from"./chunks/opencode-companion-xg15ze3q.mjs";function t(e){let r=JSON.parse(e??""),n=O(r,"cmd"),c=s(r)?r.args:void 0;if(n===void 0||!ee(c))throw Error("The launcher spec needs cmd and args.");return{cmd:n,args:c,cwd:O(r,"cwd"),logFile:O(r,"logFile")}}function i(e){process.stderr.write(`${h(e)}
`),process.exit(1)}try{let{cmd:e,args:r,cwd:n,logFile:c}=t(process.argv[2]),o=Zc(e,r,{cwd:n,logFile:c});if(o.once("error",i),o.pid)process.stdout.write(`${o.pid}
`),process.exit(0)}catch(e){i(e)}

//# debugId=3C7FB15EA1AB42F864756E2164756E21

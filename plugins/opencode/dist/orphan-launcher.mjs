import{js}from"./chunks/opencode-companion-2p7em4j1.mjs";import{t,U,v}from"./chunks/opencode-companion-zt3nqxhp.mjs";import{d}from"./chunks/opencode-companion-35va5448.mjs";function i(e){let r=JSON.parse(e??""),n=v(r,"cmd"),s=t(r)?r.args:void 0;if(n===void 0||!U(s))throw Error("The launcher spec needs cmd and args.");return{cmd:n,args:s,cwd:v(r,"cwd"),logFile:v(r,"logFile")}}function o(e){process.stderr.write(`${d(e)}
`),process.exit(1)}try{let{cmd:e,args:r,cwd:n,logFile:s}=i(process.argv[2]),c=js(e,r,{cwd:n,logFile:s});if(c.once("error",o),c.pid)process.stdout.write(`${c.pid}
`),process.exit(0)}catch(e){o(e)}

//# debugId=52EF20429080779E64756E2164756E21
//# sourceMappingURL=orphan-launcher.mjs.map

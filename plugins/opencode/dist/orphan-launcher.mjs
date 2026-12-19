import{Ll}from"./chunks/opencode-companion-wdzcfj5f.mjs";import{M}from"./chunks/opencode-companion-8c9sqygb.mjs";import{s,ae,I}from"./chunks/opencode-companion-5tngcgqr.mjs";function t(e){let r=JSON.parse(e??""),n=I(r,"cmd"),c=s(r)?r.args:void 0;if(n===void 0||!ae(c))throw Error("The launcher spec needs cmd and args.");return{cmd:n,args:c,cwd:I(r,"cwd"),logFile:I(r,"logFile")}}function i(e){process.stderr.write(`${M(e)}
`),process.exit(1)}try{let{cmd:e,args:r,cwd:n,logFile:c}=t(process.argv[2]),o=Ll(e,r,{cwd:n,logFile:c});if(o.once("error",i),o.pid)process.stdout.write(`${o.pid}
`),process.exit(0)}catch(e){i(e)}

//# debugId=6F135C1BB16A32EE64756E2164756E21

import{Qe}from"./opencode-companion-35va5448.mjs";import a from"node:crypto";import e from"node:fs";import i from"node:path";var c=new Set(["EPERM","EACCES","EBUSY"]),rl=40,ol=25,u=new Int32Array(new SharedArrayBuffer(4));function sl(r){Atomics.wait(u,0,0,r)}function il(r){return c.has(Qe(r)??"")}function o(r){for(let t=1;;t++)try{return r()}catch(n){if(!il(n)||t>=rl)throw n;sl(ol)}}function Dr(r){e.mkdirSync(r,{recursive:!0})}function lt(r){try{return JSON.parse(o(()=>e.readFileSync(r,"utf8")))}catch{return null}}function Fd(r){let t;try{t=o(()=>e.readFileSync(r,"utf8"))}catch(n){if(Qe(n)==="ENOENT")return{exists:!1};throw n}try{return{exists:!0,data:JSON.parse(t)}}catch{return{exists:!0,invalid:!0}}}var al=(r)=>JSON.stringify(r,null,2)+`
`,cl=(r)=>`${r}.${process.pid}.${a.randomUUID()}.tmp`;function Pn(r,t){Dr(i.dirname(r));let n=cl(r);try{e.writeFileSync(n,al(t),"utf8"),o(()=>e.renameSync(n,r))}catch(s){throw e.rmSync(n,{force:!0}),s}}function zt(r,t){Dr(i.dirname(r)),e.appendFileSync(r,t+`
`,"utf8")}function Ws(r,t=10){try{return e.readFileSync(r,"utf8").split(`
`).filter(Boolean).slice(-t)}catch{return[]}}function Nr(r,t){let n=i.relative(r,t);return n!==".."&&!n.startsWith(`..${i.sep}`)&&!i.isAbsolute(n)}function Mr(r,t){return(i.relative(r,t)||".").split(i.sep).join("/")}function tt(r){try{return e.realpathSync.native(r)}catch{return i.resolve(r)}}
export{rl,ol,sl,il,Dr,lt,Fd,al,cl,Pn,zt,Ws,Nr,Mr,tt};

//# debugId=B1BF621205B009CA64756E2164756E21
//# sourceMappingURL=opencode-companion-y0aweftd.mjs.map

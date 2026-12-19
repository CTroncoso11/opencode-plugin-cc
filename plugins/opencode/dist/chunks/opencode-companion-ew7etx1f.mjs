import{$n}from"./opencode-companion-jsrvgf7y.mjs";import{No}from"./opencode-companion-1sjpm854.mjs";import{Sr,Nc,k,e,N,wd,qs}from"./opencode-companion-90cferj2.mjs";import{zf,Yf,Xf,Zf,tl}from"./opencode-companion-ws73ghdf.mjs";import{h}from"./opencode-companion-5fwxndeb.mjs";import o from"node:fs";import c from"node:path";var f=Sr(`${Yf} millis`).pipe(Nc({times:zf-1})),n=(r)=>N({try:r,catch:(t)=>new $n({message:h(t),cause:t})}).pipe(qs({schedule:f,while:(t)=>Xf(t.cause)})),pp=(r,t)=>e(function*(){let i=tl(r);yield*n(()=>{o.mkdirSync(c.dirname(r),{recursive:!0}),o.writeFileSync(i,t,"utf8")}),yield*n(()=>o.renameSync(i,r)).pipe(wd(()=>k(()=>o.rmSync(i,{force:!0}))))}),Le=(r,t)=>pp(r,Zf(t)),Lh=(r,t)=>n(()=>No(r,t));
export{pp,Le,Lh};

//# debugId=3BC917C6FD56F98B64756E2164756E21

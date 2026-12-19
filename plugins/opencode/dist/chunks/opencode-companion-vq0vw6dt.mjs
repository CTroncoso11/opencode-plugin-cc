import{jn}from"./opencode-companion-x2764h36.mjs";import{Fo}from"./opencode-companion-b8sacj0n.mjs";import{hr,Pc,k,e,J,hd,Us}from"./opencode-companion-ccgcw4eg.mjs";import{jf,Bf,Gf,qf,Yc}from"./opencode-companion-v4mhrby9.mjs";import{h}from"./opencode-companion-g7tn7jdg.mjs";import o from"node:fs";import c from"node:path";var f=hr(`${Bf} millis`).pipe(Pc({times:jf-1})),n=(r)=>J({try:r,catch:(t)=>new jn({message:h(t),cause:t})}).pipe(Us({schedule:f,while:(t)=>Gf(t.cause)})),sp=(r,t)=>e(function*(){let i=Yc(r);yield*n(()=>{o.mkdirSync(c.dirname(r),{recursive:!0}),o.writeFileSync(i,t,"utf8")}),yield*n(()=>o.renameSync(i,r)).pipe(hd(()=>k(()=>o.rmSync(i,{force:!0}))))}),Ne=(r,t)=>sp(r,qf(t)),Ih=(r,t)=>n(()=>Fo(r,t));
export{sp,Ne,Ih};

//# debugId=7785A5FF492BB29164756E2164756E21

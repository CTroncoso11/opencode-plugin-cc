import{ps}from"./opencode-companion-8hqja60v.mjs";import{zn}from"./opencode-companion-dpxnjw9z.mjs";import{dn,mi,u,e,j,Ja,Do}from"./opencode-companion-zs3kakp5.mjs";import{Pm,$m,_m,Mm,Ga}from"./opencode-companion-s441yesh.mjs";import{M}from"./opencode-companion-8c9sqygb.mjs";import o from"node:fs";import c from"node:path";var f=dn(`${$m} millis`).pipe(mi({times:Pm-1})),n=(r)=>j({try:r,catch:(t)=>new zn({message:M(t),cause:t})}).pipe(Do({schedule:f,while:(t)=>_m(t.cause)})),Vi=(r,t)=>e(function*(){let i=Ga(r);yield*n(()=>{o.mkdirSync(c.dirname(r),{recursive:!0}),o.writeFileSync(i,t,"utf8")}),yield*n(()=>o.renameSync(i,r)).pipe(Ja(()=>u(()=>o.rmSync(i,{force:!0}))))}),De=(r,t)=>Vi(r,Mm(t)),rS=(r,t)=>n(()=>ps(r,t));
export{Vi,De,rS};

//# debugId=DE53EB70F5883F3864756E2164756E21

import{ue}from"./opencode-companion-sz5e4e8x.mjs";import{wi,Ro,bs}from"./opencode-companion-291edzzt.mjs";import{tn}from"./opencode-companion-wvz3qqcf.mjs";import{Le}from"./opencode-companion-ew7etx1f.mjs";import{re}from"./opencode-companion-jsrvgf7y.mjs";import{e,N,De,kt,it}from"./opencode-companion-90cferj2.mjs";var Kd=(t,i)=>kt(e(function*(){let o=wi(t);yield*(yield*tn).lock(`${o}.lock`);let n=yield*ue,r=Ro(t),u=yield*i(r,n);return yield*it(Le(o,r)),u})),Lr=(t,i)=>Kd(t,(o,n)=>N({try:()=>i(o,n),catch:re})),zd=(t,i)=>Lr(t,(o,n)=>{if(o.runner===i)o.runner=null;bs(t,o,n)}).pipe(De);
export{Kd,Lr,zd};

//# debugId=BD12D4C6E6EB7C2064756E2164756E21

import{ip}from"./opencode-companion-x2764h36.mjs";import{U,Re,wx,hr,Pc,Ie,k,Me,E,Ee,Us,rn}from"./opencode-companion-ccgcw4eg.mjs";import{ua,zn,Mr,Ff}from"./opencode-companion-1kaenzgt.mjs";class Zt extends U()("opencode/FileLock"){}var r=(e)=>Ie(()=>{let o=zn(e);if(o.kind==="acquired")return Me;return E(o.kind==="held"?o.holder:null)}),c=hr("5 millis").pipe(wx,Pc({duration:`${ua} millis`})),bi=(e)=>rn(r(e),()=>k(()=>Mr(e))).pipe(Us(c),Ee((o)=>new ip({message:Ff(e,o),path:e}))),xn=Re(Zt,{lock:bi});
export{Zt,bi,xn};

//# debugId=6CE2122A2B46E56B64756E2164756E21

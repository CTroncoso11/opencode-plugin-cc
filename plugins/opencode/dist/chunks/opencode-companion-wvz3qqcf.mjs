import{fp}from"./opencode-companion-jsrvgf7y.mjs";import{J,Re,Fx,Sr,Nc,Ie,k,Me,E,Ee,qs,sn}from"./opencode-companion-90cferj2.mjs";import{ya,Qn,Dr,Bf}from"./opencode-companion-ean6gvpc.mjs";class tn extends J()("opencode/FileLock"){}var r=(e)=>Ie(()=>{let o=Qn(e);if(o.kind==="acquired")return Me;return E(o.kind==="held"?o.holder:null)}),c=Sr("5 millis").pipe(Fx,Nc({duration:`${ya} millis`})),ki=(e)=>sn(r(e),()=>k(()=>Dr(e))).pipe(qs(c),Ee((o)=>new fp({message:Bf(e,o),path:e}))),Kt=Re(tn,{lock:ki});
export{tn,ki,Kt};

//# debugId=AB3ED3CEA3E2EB2F64756E2164756E21

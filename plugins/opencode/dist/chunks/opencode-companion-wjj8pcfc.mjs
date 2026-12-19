import{Y}from"./opencode-companion-rm6sgkhe.mjs";import{Gi,Gs,qs}from"./opencode-companion-4kx3m06z.mjs";import{mn}from"./opencode-companion-8dhafv8t.mjs";import{De}from"./opencode-companion-0y0gkfe4.mjs";import{ke}from"./opencode-companion-dpxnjw9z.mjs";import{e,j,X,Ue,Ze}from"./opencode-companion-zs3kakp5.mjs";var Nu=(t,i)=>Ue(e(function*(){let o=Gi(t);yield*(yield*mn).lock(`${o}.lock`);let n=yield*Y,r=Gs(t),u=yield*i(r,n);return yield*Ze(De(o,r)),u})),so=(t,i)=>Nu(t,(o,n)=>j({try:()=>i(o,n),catch:ke})),Lu=(t,i)=>so(t,(o,n)=>{if(o.runner===i)o.runner=null;qs(t,o,n)}).pipe(X);
export{Nu,so,Lu};

//# debugId=22F0B3D2191B545F64756E2164756E21

import{Yt}from"./opencode-companion-4475zxe1.mjs";import{Pr}from"./opencode-companion-w4kcng21.mjs";import{En}from"./opencode-companion-kd63wp8e.mjs";import{o,ke}from"./opencode-companion-dpxnjw9z.mjs";import{e,j,ee}from"./opencode-companion-zs3kakp5.mjs";var S=(p,t)=>e(function*(){let r=yield*j({try:()=>Pr(p,t),catch:ke}),n=yield*En(t.schema)(r.options).pipe(ee((a)=>new o({message:a.message}))),i=yield*(yield*Yt).resolve(n.cwd??n.workspace);return{options:n,positional:r.positional,workspace:i}});
export{S};

//# debugId=7AD0D27AEB41106A64756E2164756E21

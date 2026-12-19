import{Ht}from"./opencode-companion-dwf9jf6n.mjs";import{o,re}from"./opencode-companion-jsrvgf7y.mjs";import{ur}from"./opencode-companion-kbzby6nb.mjs";import{ln}from"./opencode-companion-gv1jj8fw.mjs";import{e,N,Ee}from"./opencode-companion-90cferj2.mjs";var g=(p,t)=>e(function*(){let r=yield*N({try:()=>ur(p,t),catch:re}),n=yield*ln(t.schema)(r.options).pipe(Ee((a)=>new o({message:a.message}))),i=yield*(yield*Ht).resolve(n.cwd??n.workspace);return{options:n,positional:r.positional,workspace:i}});
export{g};

//# debugId=C78E40D5A039F22C64756E2164756E21

import{Qt}from"./opencode-companion-v4fsgn7j.mjs";import{jn}from"./opencode-companion-kntfmpqn.mjs";import{u,he}from"./opencode-companion-a9nrrpkz.mjs";import{br}from"./opencode-companion-m955ea8b.mjs";import{e,Z,pt}from"./opencode-companion-ddfac5p2.mjs";var w=(r,n)=>e(function*(){let t=yield*Z({try:()=>jn(r,n),catch:he}),o=yield*br(n.schema)(t.options).pipe(pt((i)=>new u({message:i.message}))),p=yield*(yield*Qt).resolve(o.cwd??o.workspace);return{options:o,positional:t.positional,workspace:p}});
export{w};

//# debugId=AF2F71768885137364756E2164756E21
//# sourceMappingURL=opencode-companion-hacj818n.mjs.map

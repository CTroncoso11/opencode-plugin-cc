function t(n){return typeof n==="object"&&n!==null&&!Array.isArray(n)}var U=(n)=>Array.isArray(n)&&n.every((r)=>typeof r==="string"),F=(n)=>typeof n==="string"?n:void 0,$d=(n)=>typeof n==="number"?n:void 0;function v(n,r){return t(n)?F(n[r]):void 0}function B(n,r){if(!t(n))return;let e=n[r];return t(e)?e:void 0}var oe=(n)=>t(n)?n:{},le=(n)=>typeof n==="number"?n:null,nt=(n)=>typeof n==="string"?n:null;
export{t,U,F,$d,v,B,oe,le,nt};

//# debugId=BB111DB14DD581C664756E2164756E21
//# sourceMappingURL=opencode-companion-zt3nqxhp.mjs.map

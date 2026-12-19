function s(n){return typeof n==="object"&&n!==null&&!Array.isArray(n)}var ee=(n)=>Array.isArray(n)&&n.every((r)=>typeof r==="string"),oe=(n)=>typeof n==="string"?n:void 0,WS=(n)=>typeof n==="number"?n:void 0;function O(n,r){return s(n)?oe(n[r]):void 0}function ne(n,r){if(!s(n))return;let e=n[r];return s(e)?e:void 0}var Pe=(n)=>s(n)?n:{},Qe=(n)=>typeof n==="number"?n:null,Yt=(n)=>typeof n==="string"?n:null;
export{s,ee,oe,WS,O,ne,Pe,Qe,Yt};

//# debugId=F78829151C80B40764756E2164756E21

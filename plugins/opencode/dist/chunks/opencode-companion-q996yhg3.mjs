function s(n){return typeof n==="object"&&n!==null&&!Array.isArray(n)}var te=(n)=>Array.isArray(n)&&n.every((r)=>typeof r==="string"),oe=(n)=>typeof n==="string"?n:void 0,tx=(n)=>typeof n==="number"?n:void 0;function O(n,r){return s(n)?oe(n[r]):void 0}function Q(n,r){if(!s(n))return;let e=n[r];return s(e)?e:void 0}var Pe=(n)=>s(n)?n:{},Xe=(n)=>typeof n==="number"?n:null,Xt=(n)=>typeof n==="string"?n:null;
export{s,te,oe,tx,O,Q,Pe,Xe,Xt};

//# debugId=23F1D46DF3613E8D64756E2164756E21

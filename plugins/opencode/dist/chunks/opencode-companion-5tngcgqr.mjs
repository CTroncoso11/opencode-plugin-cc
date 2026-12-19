function s(n){return typeof n==="object"&&n!==null&&!Array.isArray(n)}var ae=(n)=>Array.isArray(n)&&n.every((r)=>typeof r==="string"),ye=(n)=>typeof n==="string"?n:void 0,hb=(n)=>typeof n==="number"?n:void 0;function I(n,r){return s(n)?ye(n[r]):void 0}function te(n,r){if(!s(n))return;let e=n[r];return s(e)?e:void 0}var qe=(n)=>s(n)?n:{},pt=(n)=>typeof n==="number"?n:null,pn=(n)=>typeof n==="string"?n:null;
export{s,ae,ye,hb,I,te,qe,pt,pn};

//# debugId=B86C745CD72BF34B64756E2164756E21

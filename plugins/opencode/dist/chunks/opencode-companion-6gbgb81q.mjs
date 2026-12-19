var t=new Map;function ph(n){t.set(n.id,n)}function fh(n,e){for(let r of t.values()){let o=r.veto(n,e);if(o)return o}return null}
export{ph,fh};

//# debugId=D07F902FE95DD79F64756E2164756E21

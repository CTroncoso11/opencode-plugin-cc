function Fi(t=Date.now()){let e=new Date(t);return new Date(e.getFullYear(),e.getMonth(),e.getDate()).getTime()}function jt(t){let e=new Date(t);return`${e.getFullYear()}-${String(e.getMonth()+1).padStart(2,"0")}-${String(e.getDate()).padStart(2,"0")}`}function Mi(t,e){let r=[];for(let n=t;n<e;){let a=new Date(n),o=new Date(a.getFullYear(),a.getMonth(),a.getDate()+1).getTime();r.push({date:jt(n),from:n,to:Math.min(o,e)}),n=o}return r}
export{Fi,jt,Mi};

//# debugId=12B20077C10B68AA64756E2164756E21

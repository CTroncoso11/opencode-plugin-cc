function Ti(t=Date.now()){let e=new Date(t);return new Date(e.getFullYear(),e.getMonth(),e.getDate()).getTime()}function Jt(t){let e=new Date(t);return`${e.getFullYear()}-${String(e.getMonth()+1).padStart(2,"0")}-${String(e.getDate()).padStart(2,"0")}`}function Ii(t,e){let r=[];for(let n=t;n<e;){let a=new Date(n),o=new Date(a.getFullYear(),a.getMonth(),a.getDate()+1).getTime();r.push({date:Jt(n),from:n,to:Math.min(o,e)}),n=o}return r}
export{Ti,Jt,Ii};

//# debugId=74DB2E0044D70C4A64756E2164756E21

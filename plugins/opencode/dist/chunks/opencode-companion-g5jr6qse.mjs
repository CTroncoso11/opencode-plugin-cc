var t=new Map;function Tc(e){if(!e?.id||typeof e.onStep!=="function")throw TypeError("A step hook needs an id and an onStep function.");t.set(e.id,e)}function Ty(e){return t.delete(e)}function gd(){return[...t.values()]}var Iy=(e,n)=>!e.events||e.events.includes(n._tag);
export{Tc,Ty,gd,Iy};

//# debugId=0CF2C7407C0CDEF764756E2164756E21

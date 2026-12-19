import{zn,Mr}from"./opencode-companion-1kaenzgt.mjs";import{Qc}from"./opencode-companion-v4mhrby9.mjs";import n from"node:fs";var i=8388608,u="OPENCODE_COMPANION_LOG_MAX_BYTES";function s(t=process.env){let r=Number(t[u]);return Number.isInteger(r)&&r>0?r:i}var m=(t)=>`${t}.1`,o=(t,r)=>n.statSync(t).size>=r,c=(t)=>{try{n.rmSync(t,{force:!0})}catch{}};function y(t){let r=m(t);try{n.renameSync(t,r)}catch{let e=`${r}.stale`;c(e),n.renameSync(r,e);try{n.renameSync(t,r)}catch(a){throw n.renameSync(e,r),a}c(e)}}function g(t,r=s()){let e=`${t}.rotate.lock`;try{if(!o(t,r)||zn(e).kind!=="acquired")return!1}catch{return!1}try{if(!o(t,r))return!1;return y(t),!0}catch{return!1}finally{Mr(e)}}function Fo(t,r,e=s()){g(t,e),Qc(t,r)}
export{Fo};

//# debugId=F892CCFEEE8FD2EF64756E2164756E21

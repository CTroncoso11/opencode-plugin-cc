import{S}from"./opencode-companion-1y598749.mjs";import{A}from"./opencode-companion-ean6gvpc.mjs";import{Lt}from"./opencode-companion-ws73ghdf.mjs";import{O,Q}from"./opencode-companion-q996yhg3.mjs";var s=(t)=>O(Q(t,"routing")?.escalation,"to");function ql(t,e){let n=[],r=new Set;for(let o=e;o&&!r.has(o.id);){r.add(o.id),n.push(o);let i=s(o);o=i?S(t,i):null}return n}function En(t,e){return ql(t,e).at(-1)??e}function fc(t,e){let n=S(t,e);return n?En(t,n):null}function gh(t,e){return ql(t,e).map((n)=>n.id)}function d(t){if(t?.status!=="failed")return!1;let e=Q(Q(t,"request"),"flags")?.escalate;return Boolean(e)&&!Q(t,"routing")?.escalation&&Lt(t.pid)}function Wn(t){return A(t)||t!==null&&t!==void 0&&d(t)}
export{ql,En,fc,gh,Wn};

//# debugId=30E83669B8A4CA3C64756E2164756E21

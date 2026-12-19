import{S}from"./opencode-companion-mydps8w4.mjs";import{C}from"./opencode-companion-1kaenzgt.mjs";import{Nt}from"./opencode-companion-v4mhrby9.mjs";import{O,ne}from"./opencode-companion-xg15ze3q.mjs";var s=(t)=>O(ne(t,"routing")?.escalation,"to");function Ul(t,e){let n=[],r=new Set;for(let o=e;o&&!r.has(o.id);){r.add(o.id),n.push(o);let i=s(o);o=i?S(t,i):null}return n}function bn(t,e){return Ul(t,e).at(-1)??e}function cc(t,e){let n=S(t,e);return n?bn(t,n):null}function ah(t,e){return Ul(t,e).map((n)=>n.id)}function d(t){if(t?.status!=="failed")return!1;let e=ne(ne(t,"request"),"flags")?.escalate;return Boolean(e)&&!ne(t,"routing")?.escalation&&Nt(t.pid)}function Jn(t){return C(t)||t!==null&&t!==void 0&&d(t)}
export{Ul,bn,cc,ah,Jn};

//# debugId=BB7F969906AB840C64756E2164756E21

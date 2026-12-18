import{ue,Cu,ku}from"./opencode-companion-3e1zseg6.mjs";import{Cd,vo,Ns}from"./opencode-companion-mymbb1w9.mjs";import{Ls,Dt}from"./opencode-companion-49tp4b24.mjs";var s=Object.freeze({header:100,headerFields:110,beforeOutput:150,output:200,usage:250,changedFiles:300,footer:350});function a(e){return vo(e).map((n)=>`  Background: ${n}`)}function g(e,n){let o=Dt(e);return`${o?` "${o}"`:""}${n&&e.workspace?` [${e.workspace}]`:""}`}function f(e){let n=[],o=e.routing;if(o?.from)n.push(`retry of ${o.from}`);let r=o?.escalation,i=typeof r==="object"&&r!==null&&"to"in r?r.to:void 0;if(i)n.push(`escalated to ${String(i)}`);return n.length>0?` — ${n.join(", ")}`:""}var d=(e,n,o,r)=>`- **${e.id}** (${e.type})${g(e,n)} — ${o} — ${r}${f(e)}`;function _a(e,{showWorkspace:n=!1,emptyMessage:o="No OpenCode jobs found for this workspace."}={}){let r=[];if(e.running.length>0){r.push(`## Running Jobs
`);for(let t of e.running){let l=t.status===ue?"waiting for input":t.breadcrumb||t.phase||"running";if(r.push(d(t,n,l,t.elapsed??"just started")),r.push(...ku(t)),t.status!==ue&&!t.breadcrumb&&t.progressPreview)r.push(`  > ${t.progressPreview.split(`
`).join(`
  > `)}`);let u=Cd(t.progress);if(u)r.push(`  Progress: ${u}`);r.push(...a(t.backgroundJobs))}r.push("")}let i=e.latestFinished;if(i){if(r.push(`## Latest Finished
`),r.push(d(i,n,Ls(i),i.elapsed)),i.errorMessage)r.push(`  Error: ${i.errorMessage}`);if(Ns(i.backgroundJobs))r.push(...a(i.backgroundJobs));r.push("")}if(e.recent.length>1){r.push(`## Recent Jobs
`);for(let t of e.recent.slice(1))r.push(d(t,n,Ls(t),t.elapsed));r.push("")}if(r.length===0)r.push(o);return r.join(`
`)}function p(e,n){let o=e.filesChanged??n?.filesChanged,r=o?.files??n?.changedFiles??null;if(!r)return{summary:"unknown",stat:null,files:[]};if(r.length===0)return{summary:"none",stat:null,files:r};let i=o?.stat||null;return{summary:i?(i.split(`
`).pop()??"").trim():`${r.length} file(s)`,stat:i,files:r}}var c=new Map;function W(e){if(!e.id||typeof e.render!=="function"||!Number.isFinite(e.order))throw TypeError("A report section needs an id, a numeric order and a render function.");c.set(e.id,e)}function Fa(){return[...c.values()].sort((e,n)=>e.order-n.order)}W({id:"header",order:s.header,render:(e,n)=>[`## Job: ${e.id}`,"",`- **Type**: ${e.type??"unknown"}`,`- **Status**: ${Ls(e)}`,`- **Agent**: ${e.agent??"unknown"}`,`- **Model**: ${e.model??"agent default"}`,`- **Duration**: ${e.elapsed??"unknown"}`,`- **OpenCode Session**: ${e.opencodeSessionId??"none"}`,`- **Workspace**: ${e.workspace??"unknown"}`,`- **Files Changed**: ${p(e,n).summary}`].join(`
`)});W({id:"output",order:s.output,render:(e,n)=>{if(Cu(e))return null;if(e.status==="failed"||e.status==="cancelled")return["### Error","",e.errorMessage??"Unknown error"].join(`
`);return["### Output","",(n?.rendered??n?.summary??e.result)||"(No output captured)"].join(`
`)}});W({id:"changed-files",order:s.changedFiles,render:(e,n)=>{let o=p(e,n);if(o.stat)return["### Changed Files","","```",o.stat,"```"].join(`
`);if(o.files.length>0)return["### Changed Files","",...o.files.map((r)=>`- ${r}`)].join(`
`);return null}});var h=(e)=>e.split(`
`).every((n)=>n.startsWith("- "));function hu(e,n){let o=[],r=!1;for(let i of Fa()){let t=i.render(e,n);if(!t)continue;if(r&&i.order>s.header&&i.order<s.output&&h(t)){o[o.length-1]+=`
${t}`;continue}o.push(t),r=i.order===s.header}return o.join(`

`)}function xu(e,n){let o=String(e??"").trim()||"OpenCode review completed without any output.";return["# OpenCode Review","",`Target: ${n.label}`,"",o,""].join(`
`)}function Su(e){let n=[];if(n.push(`## OpenCode Setup Status
`),n.push(`- **Installed**: ${e.installed?"Yes":"No"}`),e.version)n.push(`- **Version**: ${e.version}`);if(e.serverRunning!==void 0)n.push(`- **Server Running**: ${e.serverRunning?"Yes":"No"}`);if(e.serverVersion)n.push(`- **Server Version**: ${e.serverVersion} (bundled client ${e.clientVersion??"unknown"})`);if(e.versionWarning)n.push(`- **Warning**: ${e.versionWarning}`);if(e.providers&&e.providers.length>0)n.push(`- **Configured Providers**: ${e.providers.join(", ")}`);else if(e.providersError)n.push(`- **Providers**: Could not list providers: ${e.providersError}`);else if(e.installed)n.push("- **Providers**: None configured. Open OpenCode and run `/connect` to sign in.");if(e.reviewGate!==void 0)n.push(`- **Review Gate**: ${e.reviewGate?"Enabled":"Disabled"}`);return n.join(`
`)}
export{_a,W,Fa,hu,xu,Su};

//# debugId=C05CF84B58C2D3AE64756E2164756E21
//# sourceMappingURL=opencode-companion-s9xer1qm.mjs.map

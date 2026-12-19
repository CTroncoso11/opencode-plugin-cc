import{jh,Ui,Ec}from"./opencode-companion-t04he0ks.mjs";import{le,CS,vS}from"./opencode-companion-47y7b2y4.mjs";import{Od,Dt}from"./opencode-companion-1kaenzgt.mjs";var zr=Object.freeze({header:100,headerFields:110,beforeOutput:150,output:200,usage:250,changedFiles:300,footer:350});function u(e){return Ui(e).map((n)=>`  Background: ${n}`)}function c(e,n){let o=Dt(e);return`${o?` "${o}"`:""}${n&&e.workspace?` [${e.workspace}]`:""}`}function g(e){let n=[],o=e.routing;if(o?.from)n.push(`retry of ${o.from}`);let r=o?.escalation,i=typeof r==="object"&&r!==null&&"to"in r?r.to:void 0;if(i)n.push(`escalated to ${String(i)}`);return n.length>0?` — ${n.join(", ")}`:""}var s=(e,n,o,r)=>`- **${e.id}** (${e.type})${c(e,n)} — ${o} — ${r}${g(e)}`;function Dp(e,{showWorkspace:n=!1,emptyMessage:o="No OpenCode jobs found for this workspace."}={}){let r=[];if(e.running.length>0){r.push(`## Running Jobs
`);for(let t of e.running){let d=t.status===le?"waiting for input":t.breadcrumb||t.phase||"running";if(r.push(s(t,n,d,t.elapsed??"just started")),r.push(...vS(t)),t.status!==le&&!t.breadcrumb&&t.progressPreview)r.push(`  > ${t.progressPreview.split(`
`).join(`
  > `)}`);let l=jh(t.progress);if(l)r.push(`  Progress: ${l}`);r.push(...u(t.backgroundJobs))}r.push("")}let i=e.latestFinished;if(i){if(r.push(`## Latest Finished
`),r.push(s(i,n,Od(i),i.elapsed)),i.errorMessage)r.push(`  Error: ${i.errorMessage}`);if(Ec(i.backgroundJobs))r.push(...u(i.backgroundJobs));r.push("")}if(e.recent.length>1){r.push(`## Recent Jobs
`);for(let t of e.recent.slice(1))r.push(s(t,n,Od(t),t.elapsed));r.push("")}if(r.length===0)r.push(o);return r.join(`
`)}function a(e,n){let o=e.filesChanged??n?.filesChanged,r=o?.files??n?.changedFiles??null;if(!r)return{summary:"unknown",stat:null,files:[]};if(r.length===0)return{summary:"none",stat:null,files:r};let i=o?.stat||null;return{summary:i?(i.split(`
`).pop()??"").trim():`${r.length} file(s)`,stat:i,files:r}}var p=new Map;function Z(e){if(!e.id||typeof e.render!=="function"||!Number.isFinite(e.order))throw TypeError("A report section needs an id, a numeric order and a render function.");p.set(e.id,e)}function Kl(){return[...p.values()].sort((e,n)=>e.order-n.order)}Z({id:"header",order:zr.header,render:(e,n)=>[`## Job: ${e.id}`,"",`- **Type**: ${e.type??"unknown"}`,`- **Status**: ${Od(e)}`,`- **Agent**: ${e.agent??"unknown"}`,`- **Model**: ${e.model??"agent default"}`,`- **Duration**: ${e.elapsed??"unknown"}`,`- **OpenCode Session**: ${e.opencodeSessionId??"none"}`,`- **Workspace**: ${e.workspace??"unknown"}`,`- **Files Changed**: ${a(e,n).summary}`].join(`
`)});Z({id:"output",order:zr.output,render:(e,n)=>{if(CS(e))return null;if(e.status==="failed"||e.status==="cancelled")return["### Error","",e.errorMessage??"Unknown error"].join(`
`);return["### Output","",(n?.rendered??n?.summary??e.result)||"(No output captured)"].join(`
`)}});Z({id:"changed-files",order:zr.changedFiles,render:(e,n)=>{let o=a(e,n);if(o.stat)return["### Changed Files","","```",o.stat,"```"].join(`
`);if(o.files.length>0)return["### Changed Files","",...o.files.map((r)=>`- ${r}`)].join(`
`);return null}});var f=(e)=>e.split(`
`).every((n)=>n.startsWith("- "));function Do(e,n){let o=[],r=!1;for(let i of Kl()){let t=i.render(e,n);if(!t)continue;if(r&&i.order>zr.header&&i.order<zr.output&&f(t)){o[o.length-1]+=`
${t}`;continue}o.push(t),r=i.order===zr.header}return o.join(`

`)}function Lh(e,n){let o=String(e??"").trim()||"OpenCode review completed without any output.";return["# OpenCode Review","",`Target: ${n.label}`,"",o,""].join(`
`)}function Uh(e){let n=[];if(n.push(`## OpenCode Setup Status
`),n.push(`- **Installed**: ${e.installed?"Yes":"No"}`),e.version)n.push(`- **Version**: ${e.version}`);if(e.serverRunning!==void 0)n.push(`- **Server Running**: ${e.serverRunning?"Yes":"No"}`);if(e.serverVersion)n.push(`- **Server Version**: ${e.serverVersion} (bundled client ${e.clientVersion??"unknown"})`);if(e.versionWarning)n.push(`- **Warning**: ${e.versionWarning}`);if(e.providers&&e.providers.length>0)n.push(`- **Configured Providers**: ${e.providers.join(", ")}`);else if(e.providersError)n.push(`- **Providers**: Could not list providers: ${e.providersError}`);else if(e.installed)n.push("- **Providers**: None configured. Open OpenCode and run `/connect` to sign in.");if(e.reviewGate!==void 0)n.push(`- **Review Gate**: ${e.reviewGate?"Enabled":"Disabled"}`);return n.join(`
`)}
export{zr,Dp,Z,Kl,Do,Lh,Uh};

//# debugId=E19E30A6CE4EA89664756E2164756E21

import"./opencode-companion-cmpc4gjc.mjs";import{Z}from"./opencode-companion-f5qyerwa.mjs";import{Oo}from"./opencode-companion-mc30b5wy.mjs";var p=40;function n(r){let e=r.attempts??0;return r.passed===!0?`passed${e>1?` on attempt ${e}`:""}`:r.passed===!1?`failed (${e} attempt${e===1?"":"s"})`:"not run"}Z({id:"verify",order:260,summary:(r)=>r.verify?.cmd?`- **Verify**: \`${r.verify.cmd}\` ${n(r.verify)}`:null,render(r){let e=r.verify;if(!e?.cmd)return null;let t=["### Verify","",`- **Command**: \`${e.cmd}\``,`- **Result**: ${n(e)}`];if(e.passed===!1&&e.output)t.push("","```",e.output.split(/\r?\n/).slice(-p).join(`
`),"```");return t.join(`
`)}});function s(r){let e=Oo(r.planApproval);if(!e||r.status!=="completed")return null;if(e.status==="approved")return["### Plan","",`Approved; job ${e.approvedBy??"unknown"} builds it in the same OpenCode session.`].join(`
`);if(e.status==="superseded")return["### Plan","",`Revised; approve the revised plan of job ${e.supersededBy} instead.`].join(`
`);if(e.status!=="pending")return null;return["### Plan awaiting approval","","OpenCode only planned; no file was changed. To build this plan in the same OpenCode session:","",`- approve: \`approve ${r.id} [notes]\` (or \`task --resume-job ${r.id} --approve\`)`,`- revise: \`task --resume-job ${r.id} --plan-first "<feedback>"\``].join(`
`)}Z({id:"plan-approval",order:350,render:s,summary:s});

//# debugId=D6F24161B63C606F64756E2164756E21

import"./opencode-companion-tewsp0qt.mjs";import{W}from"./opencode-companion-s9xer1qm.mjs";import{Bn}from"./opencode-companion-mnmk3zv0.mjs";var p=40;function n(r){let e=r.attempts??0;return r.passed===!0?`passed${e>1?` on attempt ${e}`:""}`:r.passed===!1?`failed (${e} attempt${e===1?"":"s"})`:"not run"}W({id:"verify",order:260,summary:(r)=>r.verify?.cmd?`- **Verify**: \`${r.verify.cmd}\` ${n(r.verify)}`:null,render(r){let e=r.verify;if(!e?.cmd)return null;let t=["### Verify","",`- **Command**: \`${e.cmd}\``,`- **Result**: ${n(e)}`];if(e.passed===!1&&e.output)t.push("","```",e.output.split(/\r?\n/).slice(-p).join(`
`),"```");return t.join(`
`)}});function s(r){let e=Bn(r.planApproval);if(!e||r.status!=="completed")return null;if(e.status==="approved")return["### Plan","",`Approved; job ${e.approvedBy??"unknown"} builds it in the same OpenCode session.`].join(`
`);if(e.status==="superseded")return["### Plan","",`Revised; approve the revised plan of job ${e.supersededBy} instead.`].join(`
`);if(e.status!=="pending")return null;return["### Plan awaiting approval","","OpenCode only planned; no file was changed. To build this plan in the same OpenCode session:","",`- approve: \`approve ${r.id} [notes]\` (or \`task --resume-job ${r.id} --approve\`)`,`- revise: \`task --resume-job ${r.id} --plan-first "<feedback>"\``].join(`
`)}W({id:"plan-approval",order:350,render:s,summary:s});

//# debugId=BCEA944EC013021464756E2164756E21
//# sourceMappingURL=flows-verify-zqtbfj3s.mjs.map

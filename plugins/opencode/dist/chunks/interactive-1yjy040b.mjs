import{le}from"./opencode-companion-05vsytez.mjs";import{Nf}from"./opencode-companion-hdzjy2g3.mjs";function r(e){if(!e.dismissedInput||e.status!=="failed")return null;return`- **Stopped**: OpenCode's question was dismissed (answer --reject), which ends its step. Continue with: followup ${e.id} "<message>"`}le({id:"inbox",order:150,render:Nf,summary:Nf});le({id:"dismissed-input",order:110,render:r,summary:r});

//# debugId=6BA807B1C3C4778364756E2164756E21

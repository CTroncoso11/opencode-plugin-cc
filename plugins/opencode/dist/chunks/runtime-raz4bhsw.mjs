import{Z}from"./opencode-companion-f5qyerwa.mjs";import{Ui}from"./opencode-companion-t04he0ks.mjs";Z({id:"background-jobs",order:350,render:(n)=>{let o=Ui(n.backgroundJobs);return o.length?["### OpenCode Background Jobs","",...o.map((r)=>`- ${r}`)].join(`
`):null},summary:(n)=>{let o=Ui(n.backgroundJobs);return o.length?`- **OpenCode Background Jobs**: ${o.join("; ")}`:null}});

//# debugId=105450E59EB4E6AA64756E2164756E21

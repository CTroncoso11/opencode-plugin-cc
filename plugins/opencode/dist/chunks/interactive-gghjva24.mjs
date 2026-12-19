import{Z}from"./opencode-companion-f5qyerwa.mjs";import{Of}from"./opencode-companion-47y7b2y4.mjs";function r(e){if(!e.dismissedInput||e.status!=="failed")return null;return`- **Stopped**: OpenCode's question was dismissed (answer --reject), which ends its step. Continue with: followup ${e.id} "<message>"`}Z({id:"inbox",order:150,render:Of,summary:Of});Z({id:"dismissed-input",order:110,render:r,summary:r});

//# debugId=DC5BD8736A38211B64756E2164756E21

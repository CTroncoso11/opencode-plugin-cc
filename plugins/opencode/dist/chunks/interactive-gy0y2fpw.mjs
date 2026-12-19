import{ee}from"./opencode-companion-hy6ae6ee.mjs";import{Df}from"./opencode-companion-tn6mx8as.mjs";function r(e){if(!e.dismissedInput||e.status!=="failed")return null;return`- **Stopped**: OpenCode's question was dismissed (answer --reject), which ends its step. Continue with: followup ${e.id} "<message>"`}ee({id:"inbox",order:150,render:Df,summary:Df});ee({id:"dismissed-input",order:110,render:r,summary:r});

//# debugId=DCBB1AD3BD7E9C6F64756E2164756E21

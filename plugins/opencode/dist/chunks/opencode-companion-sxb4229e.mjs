import u from"node:fs";import t from"node:path";var e=t.join(".claude-plugin","plugin.json"),s="dist";function g(r){for(let n=r;;n=t.dirname(n)){if(u.existsSync(t.join(n,e)))return n;if(t.dirname(n)===n)throw Error(`No ${e} at or above ${r}.`)}}function p(r,n){let i=t.relative(t.join(r,s),n);return!i.startsWith("..")&&!t.isAbsolute(i)}function l(r,n,i){return n?t.join(r,s,t.basename(i)):t.join(r,"src",i.replace(/\.mjs$/,".ts"))}var o;function hn(){return o??=g(import.meta.dirname),o}function a(){return p(hn(),import.meta.dirname)}function c(r){return l(hn(),a(),r)}function kt(r,n){return[...!a()&&process.versions.bun===void 0?["--experimental-strip-types","--disable-warning=ExperimentalWarning"]:[],c(r),...n]}
export{hn,kt};

//# debugId=2D413EC65B7E716F64756E2164756E21

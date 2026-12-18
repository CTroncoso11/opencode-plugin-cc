// What opens a URL or a file in the user's desktop, per platform.

export interface OpenerCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

/** The OpenCode desktop link to a session. */
export const sessionUrl = (sessionId: string): string => `opencode://session/${encodeURIComponent(sessionId)}`;

/** The command that opens `target` (a URL or a file path) with its default application. */
export function openerFor(platform: NodeJS.Platform, target: string): OpenerCommand {
  if (platform === "win32") return { command: "rundll32", args: ["url.dll,FileProtocolHandler", target] };
  if (platform === "darwin") return { command: "open", args: [target] };
  return { command: "xdg-open", args: [target] };
}

// Best-effort desktop notifications: a Windows toast through Windows
// PowerShell, osascript on macOS, notify-send elsewhere.
// Plain on purpose: it only starts a detached process and nothing waits for it, so there is nothing to interrupt or clean up.

import { spawnDetached, type DetachedOptions } from "./process.ts";

const TITLE_ENV = "OPENCODE_NOTIFY_TITLE";
const BODY_ENV = "OPENCODE_NOTIFY_BODY";
const MAX_BODY = 240;

// The text comes from environment variables, so it is never parsed as script.
const WINDOWS_TOAST = [
  "$ErrorActionPreference = 'Stop'",
  "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null",
  "$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
  "$text = $xml.GetElementsByTagName('text')",
  `$text.Item(0).AppendChild($xml.CreateTextNode($env:${TITLE_ENV})) > $null`,
  `$text.Item(1).AppendChild($xml.CreateTextNode($env:${BODY_ENV})) > $null`,
  "$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($xml))",
].join("\n");

export interface NotificationCommand {
  readonly command: string;
  readonly args: string[];
  readonly env?: Record<string, string>;
}

/** The command that shows a notification on `platform` (a process.platform value). */
export function notificationCommand(platform: string, title: string, body: string): NotificationCommand {
  const text = body.length > MAX_BODY ? `${body.slice(0, MAX_BODY - 3)}...` : body;
  if (platform === "win32") {
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(WINDOWS_TOAST, "utf16le").toString("base64")],
      env: { [TITLE_ENV]: title, [BODY_ENV]: text },
    };
  }
  if (platform === "darwin") {
    return {
      command: "osascript",
      args: ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", title, text],
    };
  }
  return { command: "notify-send", args: ["--app-name=OpenCode", "--", title, text] };
}

/** What sendNotification uses; tests replace it. */
export interface NotificationDeps {
  readonly platform?: string;
  readonly spawn?: (command: string, args: string[], options: DetachedOptions) => { once(event: "error", listener: () => void): unknown };
}

/** Show a notification without waiting for it. Never throws; whether a notifier process was started. */
export function sendNotification(
  title: string,
  body: string,
  { platform = process.platform, spawn = spawnDetached }: NotificationDeps = {},
): boolean {
  try {
    const { command, args, env } = notificationCommand(platform, title, body);
    const child = spawn(command, args, env ? { env } : {});
    child.once("error", () => {});
    return true;
  } catch {
    return false;
  }
}

export interface NotifierHandle {
  send: (title: string, body: string) => boolean;
}

/** Replaceable in tests. */
export const notifier: NotifierHandle = { send: sendNotification };

import { spawn } from "node:child_process";
import { chmod, lstat, mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { resolveDaemonBinary } from "./engine.js";

export type ServicePlatform = "darwin" | "linux";
export type ServiceAction = "install" | "uninstall" | "status" | "print-config";

export interface ServiceManagerOptions {
  action: ServiceAction;
  home?: string;
  serviceDir?: string;
  logDir?: string;
  daemonBinary?: string;
  daemonHome?: string;
  platform?: ServicePlatform;
  dryRun?: boolean;
  runner?: (command: string, args: readonly string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
}

export interface ServicePlan {
  ok: true;
  action: ServiceAction;
  platform: ServicePlatform;
  serviceFile: string;
  logDir: string;
  config: string;
  commands: string[][];
  dryRun: boolean;
  state?: "installed" | "not_installed" | "running" | "stopped" | "unknown";
  changed?: boolean;
}

export const LAUNCH_AGENT_LABEL = "dev.agent-session-protocol.sesdbd";

export function defaultServicePaths(platform: ServicePlatform, home = homedir(), serviceDir?: string, logDir?: string): { serviceFile: string; logDir: string } {
  const directory = serviceDir ?? (platform === "darwin" ? join(home, "Library", "LaunchAgents") : join(home, ".config", "systemd", "user"));
  return {
    serviceFile: join(directory, platform === "darwin" ? `${LAUNCH_AGENT_LABEL}.plist` : "sesdbd.service"),
    logDir: logDir ?? join(home, ".sesdb", "logs"),
  };
}

function xml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function validatePaths(...paths: string[]): void {
  for (const path of paths) {
    if (!isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path)) {
      throw new Error("Service paths must be absolute and free of control characters");
    }
  }
}

function systemdString(value: string): string {
  return '"' + value.replaceAll("%", "%%").replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"';
}

export function buildLaunchAgentPlist(options: { daemonBinary: string; daemonHome: string; logDir: string }): string {
  validatePaths(options.daemonBinary, options.daemonHome, options.logDir);
  const stdout = join(options.logDir, "sesdbd.stdout.log");
  const stderr = join(options.logDir, "sesdbd.stderr.log");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(options.daemonBinary)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>SESDB_HOME</key><string>${xml(options.daemonHome)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xml(stdout)}</string>
  <key>StandardErrorPath</key><string>${xml(stderr)}</string>
</dict>
</plist>
`;
}

export function buildSystemdUnit(options: { daemonBinary: string; daemonHome: string; logDir: string }): string {
  validatePaths(options.daemonBinary, options.daemonHome, options.logDir);
  // systemd does not create arbitrary log files for StandardOutput=file: until
  // newer releases; the directory is created by the installer with mode 0700.
  return `[Unit]
Description=SesDB local session daemon
After=default.target

[Service]
Type=simple
Environment=${systemdString("SESDB_HOME=" + options.daemonHome)}
ExecStart=${systemdString(options.daemonBinary)}
Restart=on-failure
RestartSec=2
StandardOutput=append:${systemdString(join(options.logDir, "sesdbd.stdout.log"))}
StandardError=append:${systemdString(join(options.logDir, "sesdbd.stderr.log"))}

[Install]
WantedBy=default.target
`;
}

async function pathExists(path: string): Promise<boolean> {
  try { await stat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

async function defaultRunner(command: string, args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", code => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function serviceCommands(platform: ServicePlatform, action: ServiceAction, serviceFile: string): string[][] {
  if (platform === "darwin") {
    const domain = `gui/${process.getuid?.() ?? 501}`;
    if (action === "install") return [["launchctl", "bootstrap", domain, serviceFile], ["launchctl", "kickstart", "-k", `${domain}/${LAUNCH_AGENT_LABEL}`]];
    if (action === "uninstall") return [["launchctl", "bootout", domain, serviceFile]];
    if (action === "status") return [["launchctl", "print", `${domain}/${LAUNCH_AGENT_LABEL}`]];
    return [];
  }
  if (action === "install") return [["systemctl", "--user", "daemon-reload"], ["systemctl", "--user", "enable", "--now", "sesdbd.service"]];
  if (action === "uninstall") return [["systemctl", "--user", "disable", "--now", "sesdbd.service"]];
  if (action === "status") return [["systemctl", "--user", "is-active", "sesdbd.service"]];
  return [];
}

/** Dry-run never writes or runs commands. Status previews the installed config. */
export async function manageService(options: ServiceManagerOptions): Promise<ServicePlan> {
  const platform = options.platform ?? (process.platform === "darwin" ? "darwin" : "linux");
  if (platform !== "darwin" && platform !== "linux") throw new Error(`unsupported service platform: ${platform}`);
  const home = options.home ?? homedir();
  const { serviceFile, logDir } = defaultServicePaths(platform, home, options.serviceDir, options.logDir);
  const daemonHome = options.daemonHome ?? join(home, ".sesdb");
  validatePaths(options.serviceDir ?? dirname(serviceFile), daemonHome, logDir);
  let config = "";
  if (options.action === "install" || options.action === "print-config") {
    const daemonBinary = resolveDaemonBinary(options.daemonBinary);
    config = platform === "darwin"
      ? buildLaunchAgentPlist({ daemonBinary, daemonHome, logDir })
      : buildSystemdUnit({ daemonBinary, daemonHome, logDir });
  }
  const commands = serviceCommands(platform, options.action, serviceFile);
  const plan: ServicePlan = { ok: true, action: options.action, platform, serviceFile, logDir, config, commands, dryRun: Boolean(options.dryRun) };
  const runner = options.runner ?? defaultRunner;
  if (options.action === "status") {
    try {
      if ((await lstat(serviceFile)).isFile()) plan.config = await readInstalledServiceConfig(serviceFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      plan.state = "not_installed";
      return plan;
    }
    if (!options.dryRun) {
      try {
        const result = await runner(commands[0]![0]!, commands[0]!.slice(1));
        plan.state = result.code === 0 ? (platform === "linux" && result.stdout.trim() !== "active" ? "stopped" : "running") : "stopped";
      } catch { plan.state = "unknown"; }
    }
    return plan;
  }
  if (options.dryRun || options.action === "print-config") return plan;

  if (options.action === "install") {
    await mkdir(dirname(serviceFile), { recursive: true, mode: 0o700 });
    await mkdir(logDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") await chmod(logDir, 0o700);
    const temporary = `${serviceFile}.tmp-${process.pid}`;
    await writeFile(temporary, config, { mode: 0o600 });
    await chmod(temporary, 0o600);
    const { rename } = await import("node:fs/promises");
    await rename(temporary, serviceFile);
    plan.changed = true;
  } else {
    // Stop before removing the unit/plist; a missing service is idempotent.
    if (await pathExists(serviceFile)) {
      try { await runner(commands[0]![0]!, commands[0]!.slice(1)); } catch { /* removal remains idempotent */ }
      await unlink(serviceFile);
      plan.changed = true;
    } else plan.changed = false;
    plan.state = "not_installed";
    return plan;
  }

  for (const command of commands) {
    const result = await runner(command[0]!, command.slice(1));
    if (result.code !== 0) throw new Error(`${command.join(" ")} failed (${result.code}): ${result.stderr.trim() || result.stdout.trim()}`);
  }
  plan.state = "running";
  return plan;
}

export async function readInstalledServiceConfig(path: string): Promise<string> {
  return readFile(path, "utf8");
}

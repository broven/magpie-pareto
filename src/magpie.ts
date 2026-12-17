import { magpieEnv } from "./config";

export interface ServiceOptions {
  port?: number;
  magpieBin?: string;
  retry?: boolean;
  log?: boolean;
}

export function resolveMagpieBin(options: ServiceOptions = {}): string {
  if (options.magpieBin) return options.magpieBin;
  // PARETO_MAGPIE_BIN is the E2E's: a wrapper that answers `model price`
  // from fixtures and hands every other command to the real magpie.
  const override = process.env.PARETO_MAGPIE_BIN;
  if (override) return override;
  const found = Bun.which("magpie");
  return found || "/Applications/magpie.app/Contents/MacOS/magpie";
}

export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:=+,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

export function commandLine(args: string[]): string {
  return ["magpie", ...args.map(shellQuote)].join(" ");
}

export interface CommandResult {
  command: string;
  code: number;
  stdout: string;
  stderr: string;
}

export function cliEnv(): Record<string, string> {
  return { ...(process.env as Record<string, string>), ...magpieEnv() };
}

export async function runMagpie(
  bin: string,
  args: string[],
  options: { timeoutMs?: number } = {},
): Promise<CommandResult> {
  const command = commandLine(args);
  try {
    const proc = Bun.spawn([bin, ...args], { env: cliEnv(), stdout: "pipe", stderr: "pipe" });
    // Every price lookup is one process: a hung one must not hold the rest.
    const timer = options.timeoutMs ? setTimeout(() => { try { proc.kill(); } catch { /* already gone */ } }, options.timeoutMs) : null;
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { command, code, stdout, stderr };
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (error: any) {
    return { command, code: -1, stdout: "", stderr: error?.message ?? String(error) };
  }
}

/** Resolve package-manager JavaScript entry points without a Windows command shell. */
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

/**
 * Resolve an npm or pnpm command for the current host.
 * @param {'npm' | 'pnpm'} name - Package manager to execute.
 * @param {string[]} args - Arguments passed without shell interpolation.
 * @param {{platform?: string, executable?: string, environment?: NodeJS.ProcessEnv}} [options] - Host information.
 * @returns {{command: string, args: string[]}} Shell-free process invocation.
 */
export function packageCommand(name, args, options = {}) {
  const platform = options.platform ?? process.platform;
  const executable = options.executable ?? process.execPath;
  const environment = options.environment ?? process.env;
  if (platform !== 'win32') return { command: name, args };
  const env = name => Object.entries(environment).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
  const inherited = env('npm_execpath');
  if (inherited && existsSync(inherited) && /\.[cm]?js$/u.test(inherited)) {
    const packageRoot = resolve(dirname(inherited), '..');
    const manifest = join(packageRoot, 'package.json');
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).name === name) {
      return { command: executable, args: [inherited, ...args] };
    }
  }
  const paths = (env('PATH') ?? '').split(';').filter(Boolean);
  for (const directory of [dirname(executable), ...paths]) {
    const entry = name === 'npm'
      ? join(directory, 'node_modules', 'npm', 'bin', 'npm-cli.js')
      : join(directory, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs');
    if (existsSync(entry)) return { command: executable, args: [entry, ...args] };
    if (basename(directory).toLowerCase() === '.bin') {
      const adjacent = name === 'npm'
        ? resolve(directory, '../npm/bin/npm-cli.js') : resolve(directory, '../pnpm/bin/pnpm.cjs');
      if (existsSync(adjacent)) return { command: executable, args: [adjacent, ...args] };
    }
    if (name === 'pnpm') {
      const standalone = join(directory, 'pnpm.exe');
      if (existsSync(standalone)) return { command: standalone, args };
    }
  }
  throw new Error(`${name}: JavaScript CLI or standalone executable not found on Windows`);
}

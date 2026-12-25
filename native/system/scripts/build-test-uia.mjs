/** Compile the owned Win32 control fixture; this executable never enters a platform package. */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch)) {
  throw new Error('The UIA control fixture requires a Windows x64 or arm64 build host');
}
const root = fileURLToPath(new URL('..', import.meta.url));
let environment = { ...process.env };
if (environment.VSCMD_ARG_TGT_ARCH !== process.arch) {
  const programFiles = Object.entries(environment).find(([name]) => name.toLowerCase() === 'programfiles(x86)')?.[1];
  if (!programFiles) throw new Error('UIA fixture: Visual Studio discovery root is missing');
  const component = process.arch === 'arm64'
    ? 'Microsoft.VisualStudio.Component.VC.Tools.ARM64' : 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64';
  const located = spawnSync(join(programFiles, 'Microsoft Visual Studio/Installer/vswhere.exe'),
    ['-latest', '-products', '*', '-requires', component, '-property', 'installationPath'], {
      encoding: 'utf8', env: environment, windowsHide: true, timeout: 30_000,
    });
  if (located.error) throw located.error;
  const installation = located.status === 0 ? located.stdout.trim() : '';
  if (!installation) throw new Error(`UIA fixture: Visual Studio C++ tools are missing (${component})`);
  const script = join(installation, 'VC/Auxiliary/Build/vcvarsall.bat');
  const marker = '--- dsh uia fixture environment ---';
  const configured = spawnSync('cmd.exe', ['/d', '/s', '/c', `"call "${script}" ${process.arch} && echo ${marker} && set"`], {
    encoding: 'utf8', env: environment, windowsHide: true, windowsVerbatimArguments: true, timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (configured.error) throw configured.error;
  if (configured.status !== 0) throw new Error(`UIA fixture: MSVC environment setup failed (${configured.status})`);
  const lines = configured.stdout.split(/\r?\n/u);
  const start = lines.findIndex(line => line.trim() === marker);
  if (start < 0) throw new Error('UIA fixture: MSVC environment marker is missing');
  environment = {};
  for (const line of lines.slice(start + 1)) {
    const separator = line.indexOf('=', 1);
    if (separator > 0) environment[line.slice(0, separator)] = line.slice(separator + 1);
  }
}
const output = join(root, 'test/bin/uia-window.exe');
mkdirSync(join(root, 'test/bin'), { recursive: true });
const temporary = mkdtempSync(join(tmpdir(), 'dsh-uia-fixture-'));
try {
  const compiled = spawnSync('cl.exe', ['/nologo', '/W4', '/WX', '/O2', '/MT', '/DUNICODE', '/D_UNICODE',
    join(root, 'test/fixtures/uia-window.c'), `/Fe:${output}`, '/link', 'user32.lib', 'gdi32.lib'], {
    cwd: temporary, env: environment, stdio: 'inherit', windowsHide: true,
  });
  if (compiled.error) throw compiled.error;
  if (compiled.status !== 0) throw new Error(`UIA fixture build failed (${compiled.status ?? compiled.signal})`);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
console.log(`Built UIA fixture ${output}`);

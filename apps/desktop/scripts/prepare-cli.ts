/** Package terminal launch scripts that reuse the installed Electron runtime. */

import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Copy the platform launcher into the application's public command directory.
 * @param destination - Physical runtime/cli directory prepared for the application.
 * @param platform - Target Desktop operating system.
 * @param executableName - Packaged Windows executable basename, without its suffix.
 */
export function prepareDesktopCli(destination: string, platform: 'darwin' | 'win32', executableName = 'DeepSeek Harness'): void {
  const name = platform === 'win32' ? 'dsh.cmd' : 'dsh'
  const command = join(destination, 'bin', name)
  mkdirSync(join(destination, 'bin'), { recursive: true })
  const source = join(import.meta.dirname, '..', 'cli', name)
  if (platform === 'win32') {
    writeFileSync(command, readFileSync(source, 'utf8').replace('DeepSeek Harness.exe', `${executableName}.exe`))
  } else copyFileSync(source, command)
  if (platform === 'darwin') chmodSync(command, 0o755)
}

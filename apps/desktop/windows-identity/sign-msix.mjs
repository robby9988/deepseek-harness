/** Complete one MSIX signature with a timestamp in the same private-key operation. */
import { createHash } from 'node:crypto'
import { copyFile, lstat, mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

async function hash(path) {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Windows identity: expected a regular MSIX file')
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

/**
 * Publish one verified, timestamped MSIX without retrying any private-key operation.
 * @param {string} path Unsigned package owned by this packaging run.
 * @param {{ sign: (path: string) => Promise<void>, inspect: (path: string) => Promise<{ status: string, timestamped: boolean, thumbprint?: string }>, thumbprint: string, record: (event: object) => void }} options Supervised signer, verifier and audit callback.
 * @returns {Promise<void>} Resolves after atomic replacement with verified signed bytes.
 */
export async function completeWindowsMsixSignature(path, options) {
  const before = await hash(path)
  const staging = await mkdtemp(join(dirname(path), '.identity-sign-'))
  const candidate = join(staging, 'identity.msix')
  let completed = false
  try {
    if (process.platform === 'win32' && candidate.length >= 260) throw new Error('Windows identity: staged MSIX path exceeds SignTool MAX_PATH; use a shorter build directory')
    await copyFile(path, candidate)
    if (await hash(candidate) !== before) throw new Error('Windows identity: package changed during staging')
    options.record({ type: 'identity-signature-start', path, stagedPath: candidate })
    await options.sign(candidate)
    const signature = await options.inspect(candidate)
    if (signature.status !== 'Valid' || !signature.timestamped || signature.thumbprint?.toUpperCase() !== options.thumbprint.toUpperCase()) {
      throw new Error('Windows identity: complete MSIX signature verification failed')
    }
    const signed = await hash(candidate)
    if (await hash(path) !== before) throw new Error('Windows identity: input changed before signed package publication')
    await rename(candidate, path)
    if (await hash(path) !== signed) throw new Error('Windows identity: signed package changed during publication')
    options.record({ type: 'identity-signature-success', path })
    completed = true
  } catch (error) {
    options.record({ type: 'identity-signature-failure', path, directory: staging })
    throw error
  } finally {
    if (completed) await rm(staging, { recursive: true, force: true })
  }
}

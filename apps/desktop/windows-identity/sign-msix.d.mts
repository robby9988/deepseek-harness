/** Complete one MSIX signature with a timestamp in the same private-key operation.
 * @param path - Unsigned package owned by this build.
 * @param options - Supervised signer, verifier, certificate identity, and audit callback.
 * @returns Resolves after atomic publication of verified signed bytes.
 */
export function completeWindowsMsixSignature(path: string, options: {
  sign: (path: string) => Promise<void>
  inspect: (path: string) => Promise<{ status: string, timestamped: boolean, thumbprint?: string }>
  thumbprint: string
  record: (event: object) => void
}): Promise<void>

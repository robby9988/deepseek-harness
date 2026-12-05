/** Recovery must bind a release tag to the original verified run before exposing its source to the draft job. */

import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { load } from 'js-yaml'
import { describe, expect, it, onTestFinished } from 'vitest'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError('Expected a workflow mapping')
  return value
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('Expected a workflow string')
  return value
}

const workflow = record(load(readFileSync(
  resolve(import.meta.dirname, '../.github/workflows/fork-windows-release-recover.yml'), 'utf8',
)))
const jobs = record(workflow.jobs)
const prepare = record(jobs.prepare)
const draft = record(jobs['prepare-draft'])
const environment = Object.fromEntries(Object.entries(record(workflow.env)).map(([name, value]) => [name, text(value)]))
if (!Array.isArray(prepare.steps)) throw new TypeError('Expected recovery preparation steps')
const source = record(prepare.steps.find((step: unknown) => isRecord(step) && step.id === 'source'))
const sourceSha = 'a'.repeat(40)
const otherSha = 'b'.repeat(40)

const requiredSteps = [
  'Verify exact clean source',
  'Install locked dependencies',
  'Resolve supported build version',
  'Preflight unsigned standalone packaging',
  'Run focused native Windows regressions',
  'Run full lint after Host contracts',
  'Build full installer and run packaged runtime smoke',
  'Run complete documentation synchronization checks',
  'Verify packaged identity and disabled update services',
  'Collect installer, checksums, and source record',
  'Upload verified release assets',
]

// Only GitHub responses are replaced; Bash and jq execute the authored validation unchanged.
const mockGitHub = `
tag_reads=0
gh() {
  [[ "$1" == api ]] || return 1
  local route=''
  for argument in "$@"; do
    case "$argument" in repos/*) route="$argument" ;; esac
  done
  case "$route" in
    "repos/$GITHUB_REPOSITORY/git/ref/tags/$RELEASE_TAG")
      tag_reads=$((tag_reads + 1))
      cat "$RUNNER_TEMP/tag-$tag_reads.json" ;;
    "repos/$GITHUB_REPOSITORY/actions/runs/$SOURCE_RUN_ID/attempts/$SOURCE_RUN_ATTEMPT/jobs?per_page=100")
      cat "$RUNNER_TEMP/jobs.json" ;;
    "repos/$GITHUB_REPOSITORY/actions/runs/$SOURCE_RUN_ID/attempts/$SOURCE_RUN_ATTEMPT")
      cat "$RUNNER_TEMP/run.json" ;;
    "repos/$GITHUB_REPOSITORY/actions/artifacts/$SOURCE_ARTIFACT_ID")
      cat "$RUNNER_TEMP/artifact.json" ;;
    *) printf 'Unexpected GitHub API route: %s\\n' "$route" >&2; return 1 ;;
  esac
}
`

describe('Windows release recovery source', () => {
  it('passes the verified source from the read-only job to the draft-writing job', () => {
    expect(environment).not.toHaveProperty('SOURCE_SHA')
    expect(record(prepare.permissions).contents).toBe('read')
    expect(record(prepare.outputs).source_sha).toBe('${{ steps.source.outputs.sha }}')
    expect(draft.needs).toBe('prepare')
    expect(record(draft.env).SOURCE_SHA).toBe('${{ needs.prepare.outputs.source_sha }}')
    expect(record(draft.permissions).contents).toBe('write')
  })

  it.runIf(process.platform === 'linux').each([
    'valid', 'tag moved before verification', 'tag moved during verification', 'annotated tag', 'invalid source SHA',
    'different job source', 'different artifact source', 'different artifact digest',
  ])('validates the original build with %s', (scenario) => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-recovery-source-'))
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
    const write = (name: string, value: unknown) => { writeFileSync(join(root, name), JSON.stringify(value)) }
    const repo = { full_name: 'robby9988/deepseek-harness', id: Number(environment.SOURCE_REPOSITORY_ID) }
    const tagSha = scenario === 'tag moved before verification' ? otherSha
      : scenario === 'invalid source SHA' ? environment.RELEASE_TAG : sourceSha
    const tag = {
      ref: `refs/tags/${environment.RELEASE_TAG}`,
      object: { type: scenario === 'annotated tag' ? 'tag' : 'commit', sha: tagSha },
    }
    write('tag-1.json', tag)
    write('tag-2.json', scenario === 'tag moved during verification'
      ? { ...tag, object: { type: 'commit', sha: otherSha } } : tag)
    write('run.json', {
      id: Number(environment.SOURCE_RUN_ID), run_attempt: Number(environment.SOURCE_RUN_ATTEMPT),
      workflow_id: Number(environment.SOURCE_WORKFLOW_ID), head_sha: sourceSha,
      repository: repo, head_repository: repo, event: 'workflow_dispatch', status: 'completed',
      path: '.github/workflows/fork-windows-release.yml',
    })
    write('jobs.json', [{ jobs: [{
      id: Number(environment.SOURCE_PACKAGE_JOB_ID), run_id: Number(environment.SOURCE_RUN_ID),
      head_sha: scenario === 'different job source' ? otherSha : sourceSha,
      name: 'package', status: 'completed', conclusion: 'success',
      steps: requiredSteps.map(name => ({ name, status: 'completed', conclusion: 'success' })),
    }] }])
    write('artifact.json', {
      id: Number(environment.SOURCE_ARTIFACT_ID), name: environment.SOURCE_ARTIFACT_NAME,
      size_in_bytes: Number(environment.SOURCE_ARTIFACT_SIZE), expired: false,
      digest: scenario === 'different artifact digest' ? `sha256:${'c'.repeat(64)}` : environment.SOURCE_ARTIFACT_DIGEST,
      workflow_run: {
        id: Number(environment.SOURCE_RUN_ID),
        head_sha: scenario === 'different artifact source' ? otherSha : sourceSha,
        repository_id: repo.id, head_repository_id: repo.id,
      },
    })
    const githubEnv = join(root, 'github-env')
    const githubOutput = join(root, 'github-output')
    writeFileSync(githubEnv, '')
    writeFileSync(githubOutput, '')
    const result = spawnSync('bash', ['-c', `${mockGitHub}\n${text(source.run)}`], {
      encoding: 'utf8', timeout: 10_000,
      env: { ...process.env, ...environment, RUNNER_TEMP: root, GITHUB_REPOSITORY: repo.full_name,
        GITHUB_ENV: githubEnv, GITHUB_OUTPUT: githubOutput },
    })
    expect(result.error).toBeUndefined()
    if (scenario === 'valid') {
      expect(result.status, result.stderr).toBe(0)
      expect(readFileSync(githubEnv, 'utf8')).toBe(`SOURCE_SHA=${sourceSha}\n`)
      expect(readFileSync(githubOutput, 'utf8')).toBe(`sha=${sourceSha}\n`)
    } else {
      expect(result.status, result.stderr).not.toBe(0)
      expect(readFileSync(githubEnv, 'utf8')).toBe('')
      expect(readFileSync(githubOutput, 'utf8')).toBe('')
    }
  })
})

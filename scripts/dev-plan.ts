/** Plan local verification from explicit Git refs and current workspace declarations. */

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import ts from 'typescript'
import { collectChangeScope, type ChangeScopeReport } from './change-scope.ts'
import {
  describeDevWorkspacePackage,
  devInstructionsForPath,
  devPackageForPath,
  devRootScriptNames,
  readDevWorkspace,
  type DevDependencyKind,
  type DevPackageDetails,
  type DevWorkspacePackage,
} from './dev-workspace.ts'

/** Why a current workspace member appears in a plan. */
export type DevPackageReason =
  | { readonly kind: 'changed'; readonly path: string }
  | { readonly kind: 'dependency'; readonly dependency: string; readonly section: DevDependencyKind }
  | { readonly kind: 'conservative'; readonly code: string }

/** A package with its local references and explicit impact reasons. */
export interface DevAffectedPackage extends DevPackageDetails {
  readonly reasons: DevPackageReason[]
}

/** A condition requiring developer review outside the selected automatic checks. */
export interface DevManualItem {
  readonly code: string
  readonly message: string
  readonly paths: string[]
}

/** A shell-free command selected from known repository verification entry points. */
export type DevCheckCommand =
  | { readonly kind: 'pnpm-script'; readonly script: string; readonly args: string[] }
  | { readonly kind: 'vitest'; readonly args: string[] }

/** One selected check; executors must retain its predecessor requirements. */
export interface DevCheck {
  readonly id: string
  readonly label: string
  readonly command: DevCheckCommand
  readonly needs: string[]
  /** Serialization predecessors whose failure does not suppress independent diagnostics. */
  readonly after?: string[]
  readonly reasons: string[]
}

/** Versioned advisory plan. Creating it neither executes checks nor changes files. */
export interface DevPlanReport {
  readonly formatVersion: 1
  readonly scope: ChangeScopeReport
  readonly analysis: {
    readonly mode: 'none' | 'focused' | 'conservative'
    readonly inventory: 'worktree'
    readonly inventoryStatus: 'current' | 'incomplete'
    readonly limitations: string[]
    readonly escalations: DevManualItem[]
  }
  readonly packages: DevAffectedPackage[]
  readonly docs: string[]
  readonly checks: DevCheck[]
  readonly manual: DevManualItem[]
}

function addItem(items: DevManualItem[], code: string, message: string, paths: readonly string[]): void {
  const item = items.find(candidate => candidate.code === code)
  if (item === undefined) {
    items.push({ code, message, paths: [...new Set(paths)].sort() })
  } else {
    item.paths.push(...paths.filter(path => !item.paths.includes(path)))
    item.paths.sort()
  }
}

function isDocumentation(path: string): boolean {
  return /\.(?:md|mdx)$/u.test(path) || /\.i18n\.yaml$/u.test(path)
}

function isSource(path: string): boolean {
  return /\.(?:[cm]?[jt]sx?|css|html)$/u.test(path)
}

function isTest(path: string): boolean {
  return /\.(?:spec|test|e2e)\.[cm]?[jt]sx?$/u.test(path)
}

function changesAmbientTypes(root: string, path: string): boolean {
  if (!/\.[cm]?tsx?$/u.test(path) || !existsSync(join(root, path))) return false
  if (/\.d\.[cm]?ts$/u.test(path)) return true
  const source = ts.createSourceFile(path, readFileSync(join(root, path), 'utf8'), ts.ScriptTarget.Latest, false)
  const visit = (node: ts.Node): true | undefined => {
    if (ts.isModuleDeclaration(node)
      && (ts.isStringLiteral(node.name) || (node.flags & ts.NodeFlags.GlobalAugmentation) !== 0)) return true
    return ts.forEachChild(node, visit)
  }
  return visit(source) === true || (!ts.isExternalModule(source) && source.statements.some(statement =>
    ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) || ts.isModuleDeclaration(statement)))
}

function appendReason(affected: Map<string, DevPackageReason[]>, name: string, reason: DevPackageReason): void {
  const reasons = affected.get(name) ?? []
  const serialized = JSON.stringify(reason)
  if (!reasons.some(existing => JSON.stringify(existing) === serialized)) reasons.push(reason)
  affected.set(name, reasons)
}

function propagateManifestConsumers(packages: readonly DevWorkspacePackage[], affected: Map<string, DevPackageReason[]>): void {
  const queue = [...affected.keys()]
  const visited = new Set(queue)
  for (let index = 0; index < queue.length; index += 1) {
    const dependencyName = queue[index]
    for (const pkg of packages) {
      for (const dependency of pkg.dependencies) {
        if (!dependency.workspace || dependency.name !== dependencyName) continue
        appendReason(affected, pkg.name, { kind: 'dependency', dependency: dependency.name, section: dependency.kind })
        if (!visited.has(pkg.name)) {
          visited.add(pkg.name)
          queue.push(pkg.name)
        }
      }
    }
  }
}

function rootUnitFile(path: string): boolean {
  return /^(?:packages\/[^/]+\/[^/]+|vendor\/(?:im\/)?[^/]+|apps\/[^/]+)\/tests\/.*\.spec\.tsx?$/u.test(path)
    || /^scripts\/.*\.spec\.ts$/u.test(path)
    || /^website\/tests\/.*\.spec\.ts$/u.test(path)
}

function selectChecks(
  root: string,
  changed: readonly string[],
  packages: readonly DevAffectedPackage[],
  conservative: boolean,
  manual: DevManualItem[],
): DevCheck[] {
  const checks: DevCheck[] = []
  const scripts = devRootScriptNames(root)
  const script = (id: string, name: string, reason: string): boolean => {
    if (!scripts.has(name)) {
      addItem(manual, 'missing-check-script', 'A recommended root script is absent; choose its replacement before claiming validation.', ['package.json#scripts.' + name])
      return false
    }
    checks.push({ id, label: name, command: { kind: 'pnpm-script', script: name, args: [] }, needs: [], reasons: [reason] })
    return true
  }
  if (changed.some(isDocumentation)) script('documentation', 'doc-sync', 'Documentation or repository instructions changed.')
  const codeChanged = changed.some(path => !isDocumentation(path))
  if (!codeChanged) return checks
  script('types', 'typecheck', 'Package declarations and both compiler aggregates must remain compatible.')
  if (conservative) script('workspace', 'constraints', 'The manifest graph alone cannot narrow this change safely.')
  if (changed.some(path => path.endsWith('package.json') || path === 'pnpm-workspace.yaml' || path === 'pnpm-lock.yaml')) {
    script('dependencies', 'verify-package-dependencies', 'Dependency declarations or resolution changed.')
  }
  if (changed.some(path => /\.(?:ya?ml)$/u.test(path) && !isDocumentation(path))) {
    script('composition', 'verify-cordis-config', 'Configuration changes may alter runtime plugin composition.')
  }
  const unitFiles = new Set<string>()
  for (const pkg of packages) {
    if (!pkg.reasons.some(reason => reason.kind === 'changed')) continue
    for (const path of pkg.tests.filter(rootUnitFile)) unitFiles.add(path)
    if (pkg.tests.length === 0 && pkg.directory !== '.') {
      addItem(manual, 'no-package-tests', 'No package-local test entries were found; identify integration coverage for these changed packages.', [pkg.directory])
    }
    const otherTests = pkg.tests.filter(path => !rootUnitFile(path))
    if (otherTests.length > 0) {
      addItem(manual, 'other-test-config', 'These candidate tests require their owning e2e, snapshot, benchmark, or platform runner.', otherTests)
    }
  }
  for (const path of changed.filter(path => path.startsWith('scripts/') && isSource(path))) {
    const candidate = isTest(path) ? path : path.replace(/\.[cm]?[jt]sx?$/u, '.spec.ts')
    if (rootUnitFile(candidate) && existsSync(join(root, candidate))) unitFiles.add(candidate)
    else addItem(manual, 'script-test-selection', 'No companion unit spec was found; review which script or process tests cover this change.', [path])
  }
  if (unitFiles.size > 0) {
    const native = script('native', 'build:native-system', 'The root unit-test entry builds the host native addon before Vitest.')
    const nativeWindows = script('native-windows', 'build:native-windows', 'The root unit-test entry prepares the Windows process addon before Vitest; other hosts request no Windows artifact.')
    if (native && nativeWindows) {
      // argv are literal file filters; a user-authored path never becomes a Vitest option.
      checks.push({
        id: 'unit', label: 'Unit tests for directly changed owners',
        command: { kind: 'vitest', args: ['run', ...[...unitFiles].sort().map(path => './' + path)] },
        needs: ['native', 'native-windows'], reasons: ['Existing root Vitest test-file conventions select directly changed owners; consumers and other test tiers remain review items.'],
      })
    }
  }
  const consumers = packages.filter(pkg => !pkg.reasons.some(reason => reason.kind === 'changed'))
  if (consumers.length > 0) {
    addItem(manual, 'consumer-test-selection', 'Review affected consumer and composition tests; automatic unit selection covers directly changed owners only.', consumers.map(pkg => pkg.directory))
  }
  addItem(manual, 'built-artifacts', 'Before completion, run build:artifacts followed by build:check (or build); select built CLI/SDK/export smokes when their paths changed.', [])
  if (changed.some(path => !isDocumentation(path) && !isTest(path))) {
    addItem(manual, 'behavior-evidence', 'Determine whether model, protocol, or user-visible behavior changed; select the corresponding recorded-session scenario and check external state.', [])
  }
  if (changed.some(path => /^packages\/llm\//u.test(path))) {
    addItem(manual, 'provider-evidence', 'Select real-adapter fault-server tests and live-API evidence for changed providers; replay alone does not establish live-provider compatibility.', changed.filter(path => path.startsWith('packages/llm/')))
  }
  if (changed.some(path => /^(?:native\/|apps\/desktop\/|packages\/(?:subprocess|sandbox|shell|terminal)\/)/u.test(path))) {
    addItem(manual, 'platform-evidence', 'Review native and platform-specific validation; local selected tests do not establish Windows/macOS/Linux installation or runtime behavior.', [])
  }
  return checks.map((check, index) => {
    const previous = checks[index - 1]
    return { ...check, after: previous === undefined ? [] : [previous.id] }
  })
}

/**
 * Build an advisory verification plan using the change-scope CLI's explicit ref rules.
 * @param args - --base <ref> and optional --head <ref>; no output-format or execution flags.
 * @param cwd - Directory in the Git worktree whose current package manifests are inspected.
 * @returns Deterministic JSON-ready plan; all manual items remain unresolved by its automatic checks.
 */
export function createDevPlan(args: string[], cwd: string): DevPlanReport {
  const scope = collectChangeScope(args, cwd)
  const root = scope.repositoryRoot
  const changed = [...new Set(Object.values(scope.paths).flat())].sort()
  const removedMember = changed.some(path => path.endsWith('/package.json') && !existsSync(join(root, path)))
  const inventory = readDevWorkspace(root, removedMember)
  const affected = new Map<string, DevPackageReason[]>()
  const escalations: DevManualItem[] = []
  const manual: DevManualItem[] = []
  let inventoryStatus: 'current' | 'incomplete' = 'current'
  for (const path of changed) {
    const pkg = devPackageForPath(inventory, path)
    if (pkg !== undefined) appendReason(affected, pkg.name, { kind: 'changed', path })
    if (isDocumentation(path)) continue
    if (path === 'package.json' || path.endsWith('/package.json')) {
      addItem(escalations, 'manifest-change', 'A changed manifest may remove or redirect edges absent from the current worktree graph; review all workspace members.', [path])
      inventoryStatus = 'incomplete'
      if (!existsSync(join(root, path))) {
        addItem(escalations, 'missing-manifest', 'A deleted or renamed manifest is absent from the current inventory; previous consumers cannot be reconstructed by this report.', [path])
      }
    } else if (!existsSync(join(root, path))) {
      addItem(escalations, 'deleted-path', 'A deleted or renamed path cannot be inspected for prior declarations or runtime composition.', [path])
    } else if (changesAmbientTypes(root, path)) {
      addItem(escalations, 'ambient-types', 'Declaration merging or ambient types can affect programs without an import edge.', [path])
    }
    if (path.startsWith('scripts/gen-') || path.startsWith('packages/typert/generator/')) {
      addItem(escalations, 'generator', 'Generator changes can affect outputs and consumers beyond declared package edges.', [path])
    } else if (path.startsWith('scripts/') && !isTest(path)) {
      addItem(escalations, 'repository-script', 'Repository script callers and build-time inputs are not fully described by package manifests.', [path])
    }
    if (/\.(?:json|ya?ml)$/u.test(path) || /(?:^|\/)tsconfig[^/]*$/u.test(path)
      || path.startsWith('patches/') || /^(?:\.npmrc|\.gitignore|\.pnpmfile\.[cm]?js)$/u.test(path)) {
      addItem(escalations, 'configuration', 'Configuration, resolution, or patches may change implicit runtime or compiler relationships.', [path])
    }
    if (pkg === undefined && !path.startsWith('scripts/') && !path.startsWith('docs/')) {
      addItem(escalations, 'unowned-path', 'No current workspace member owns this path; review its consumers before narrowing verification.', [path])
    } else if (!isSource(path) && !isTest(path) && !/\.(?:json|ya?ml)$/u.test(path)) {
      addItem(escalations, 'unclassified-path', 'This file kind has no targeted impact rule; review its build and runtime consumers.', [path])
    }
  }
  if (changed.length > 0 && scope.input.head !== 'HEAD') {
    inventoryStatus = 'incomplete'
    addItem(escalations, 'worktree-inventory', 'The requested head may differ from the checkout. Paths include that comparison and current dirty files, while package metadata and tests come only from the current worktree.', [])
  }
  for (const pkg of inventory) {
    const unresolved = pkg.dependencies.filter(dependency => !dependency.workspace && /^(?:workspace:|link:|file:)/u.test(dependency.range))
    if (changed.length > 0 && unresolved.length > 0) {
      inventoryStatus = 'incomplete'
      addItem(escalations, 'unresolved-local-dependency', 'Local dependency aliases or paths are not resolved by the name-based manifest graph.', [pkg.manifestPath])
    }
  }
  const codeChanged = changed.some(path => !isDocumentation(path))
  if (codeChanged) propagateManifestConsumers(inventory, affected)
  if (escalations.length > 0) {
    for (const pkg of inventory) appendReason(affected, pkg.name, { kind: 'conservative', code: 'workspace-wide-review' })
    manual.push(...escalations.map(item => ({ ...item, paths: [...item.paths] })))
  }
  const packages = inventory.filter(pkg => affected.has(pkg.name)).map(pkg => ({
    ...describeDevWorkspacePackage(root, pkg, inventory), reasons: affected.get(pkg.name) ?? [],
  }))
  const checks = selectChecks(root, changed, packages, escalations.length > 0, manual)
  return {
    formatVersion: 1,
    scope,
    analysis: {
      mode: changed.length === 0 ? 'none' : escalations.length > 0 ? 'conservative' : 'focused',
      inventory: 'worktree',
      inventoryStatus,
      limitations: [
        'Impact follows current named manifest edges, including development and optional dependencies; it is not complete static or runtime analysis.',
        'Git-ignored files are outside change-scope. Committed paths use the requested refs; dirty paths, file contents, documentation, and tests use the current worktree.',
        'Faces identify explicit Host/Client leaf configs only. Ordinary tsconfig files require aggregate review.',
        'Test references are candidates. Automatic unit selection covers directly changed owners and uses the root runner; platform exclusions and other test tiers still apply.',
      ],
      escalations,
    },
    packages,
    docs: [...new Set(changed.flatMap(path => devInstructionsForPath(root, path)))].sort(),
    checks,
    manual,
  }
}

/**
 * Render the local planner CLI without executing its proposed checks.
 * @param args - Required --base, optional --head, and optional --json.
 * @param cwd - Directory in the worktree.
 * @returns JSON when requested, otherwise a compact plan with unresolved review items.
 */
export function renderDevPlan(args: string[], cwd: string): string {
  const { values } = parseArgs({
    args, options: { base: { type: 'string' }, head: { type: 'string' }, json: { type: 'boolean', default: false } },
    allowPositionals: false, strict: true,
  })
  const scopeArgs: string[] = []
  if (values.base !== undefined) scopeArgs.push('--base', values.base)
  if (values.head !== undefined) scopeArgs.push('--head', values.head)
  const plan = createDevPlan(scopeArgs, cwd)
  if (values.json) return JSON.stringify(plan, null, 2) + '\n'
  const lines = ['Development plan: ' + plan.analysis.mode, 'Workspace metadata: ' + plan.analysis.inventoryStatus]
  const changedPackages = plan.packages.filter(pkg => pkg.reasons.some(reason => reason.kind === 'changed'))
  lines.push('Directly changed workspace members:')
  for (const pkg of changedPackages) lines.push('  ' + pkg.name + ' (' + pkg.directory + ')')
  lines.push('Affected members: ' + String(plan.packages.length) + '; --json lists every member and reason.')
  lines.push('Selected automatic checks:')
  for (const check of plan.checks) {
    const command = check.command.kind === 'pnpm-script'
      ? ['pnpm', 'run', check.command.script, ...check.command.args]
      : ['pnpm', 'exec', 'vitest', ...check.command.args]
    lines.push('  ' + command.map(argument => JSON.stringify(argument)).join(' '))
  }
  if (plan.checks.length === 0) lines.push('  None selected.')
  lines.push('Unresolved review items:')
  for (const item of plan.manual) lines.push('  [' + item.code + '] ' + item.message)
  if (plan.manual.length === 0) lines.push('  None identified by these rules.')
  lines.push('This command only plans checks. It does not execute them or establish complete validation.')
  return lines.join('\n') + '\n'
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  try {
    process.stdout.write(renderDevPlan(process.argv.slice(2), process.cwd()))
  } catch (error) {
    process.stderr.write('dev-plan: ' + (error instanceof Error ? error.message : String(error)) + '\n')
    process.exitCode = 1
  }
}

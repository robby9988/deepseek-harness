import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { WINDOWS_DESKTOP_SCRIPT } from '../src/script.ts'

const executables = process.platform === 'win32' ? ['powershell.exe', 'pwsh.exe'] : ['pwsh']
const available = executables.flatMap((executable) => {
  const probe = spawnSync(executable, [
    '-NoProfile', '-NonInteractive', '-Command', "(Get-Command ConvertFrom-Json).Parameters.ContainsKey('DateKind')",
  ], { encoding: 'utf8', timeout: 10_000 })
  if (probe.status !== 0) return []
  const parsers = probe.stdout.trim() === 'True' ? ['automatic', 'framework'] as const : ['automatic'] as const
  return parsers.map(parser => ({ executable, parser }))
})
const limits = { maxItems: 10, maxCells: 100, maxTextChars: 10_000, maxResultBytes: 65_536 }
const bootstrap = '[Console]::InputEncoding=New-Object Text.UTF8Encoding($false); & ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))))'
const mockRegistry = `
function Get-OfficeClsid($application) {
    if ($application -eq 'outlook') { return $null }
    return [Guid]::Empty
}
`
const mockExcel = String.raw`
$grid = [Array]::CreateInstance([object], [int[]]@(2, 2))
$grid.SetValue('中文', 0, 0)
$grid.SetValue(12, 0, 1)
$grid.SetValue($null, 1, 0)
$grid.SetValue($true, 1, 1)
$fakeRange = [pscustomobject]@{ Value2 = $grid }
$fakeSheet = [pscustomobject]@{ Target = $fakeRange }
$fakeSheet | Add-Member -MemberType ScriptMethod -Name Range -Value { param($name) return $this.Target }
$fakeSheets = [pscustomobject]@{ Sheet = $fakeSheet }
$fakeSheets | Add-Member -MemberType ScriptMethod -Name Item -Value { param($name) return $this.Sheet }
$fakeBook = [pscustomobject]@{ Name = 'Book1'; Path = ''; FullName = 'Book1'; Saved = $false; Worksheets = $fakeSheets }
$fakeBooks = [pscustomobject]@{ Count = 1; Book = $fakeBook }
$fakeBooks | Add-Member -MemberType ScriptMethod -Name Item -Value { param($index) return $this.Book }
$fakeOffice = [pscustomobject]@{ Workbooks = $fakeBooks }
function Get-ActiveOffice($application) { return $fakeOffice }
$script:documents['fake-excel'] = @{ application = 'excel'; document = $fakeBook }
`

function request(operation: string, args: object, id = 'request', requestLimits = limits): object {
  return { id, operation, args, limits: requestLimits }
}

function runWorker(executable: string, parser: 'automatic' | 'framework', requests: readonly unknown[], mocks = ''): unknown[] {
  // Only external Office/registry/CIM objects and cmdlet capabilities are replaced;
  // both JSON readers, dispatch, validation, and document retention remain real.
  const capability = parser === 'framework'
    ? "function Get-Command($Name) { if ($Name -cne 'ConvertFrom-Json') { throw 'Unexpected command probe.' }; return [pscustomobject]@{ Parameters = @{} } }\n"
    : ''
  const script = capability + WINDOWS_DESKTOP_SCRIPT.replace('# JSONL request loop.', `${mocks}\n# JSONL request loop.`)
  const result = spawnSync(executable, [
    '-NoProfile', '-NonInteractive',
    ...(process.platform === 'win32' ? ['-STA'] : []),
    '-EncodedCommand', Buffer.from(bootstrap, 'utf16le').toString('base64'),
  ], {
    input: `${Buffer.from(script, 'utf8').toString('base64')}\n${requests.map(value => JSON.stringify(value)).join('\n')}\n`,
    encoding: 'utf8', timeout: 20_000, maxBuffer: 1_048_576, windowsHide: true,
  })
  expect(result.error).toBeUndefined()
  expect(result.status, result.stderr).toBe(0)
  expect(result.stderr).toBe('')
  return result.stdout.trim().split(/\r?\n/).filter(Boolean).map((line): unknown => JSON.parse(line))
}

describe.skipIf(available.length === 0)('desktop PowerShell JSONL worker', () => {
  for (const { executable, parser } of available) {
    describe(`${executable}/${parser}`, () => {
      const run = (requests: readonly unknown[], mocks = ''): unknown[] => runWorker(executable, parser, requests, mocks)
      it('compiles the interop shim and keeps reading after a rejected request', () => {
        const output = run([
          request('arbitrary_script', {}, 'bad'),
          request('capabilities', {}, 'next'),
        ], `${mockRegistry}\nInitialize-DesktopInterop`)
        expect(output).toEqual([
          { id: 'bad', ok: false, error: { code: 'WINDOWS_DESKTOP_INVALID_ARGS', message: 'Unsupported desktop operation.' } },
          { id: 'next', ok: true, value: { excel: true, word: true, outlook: false } },
        ])
      })

      it('rejects scalar and array envelopes and continues with the next object', () => {
        const output = run([
          null, false, 7, '2026-12-06T00:00:00Z', [], [request('capabilities', {})],
          request('capabilities', {}, 'next'),
        ], mockRegistry)
        expect(output).toHaveLength(7)
        for (const response of output.slice(0, -1)) {
          expect(response).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_INVALID_ARGS' } })
        }
        expect(output[6]).toEqual({ id: 'next', ok: true, value: { excel: true, word: true, outlook: false } })
      })

      it('preserves mixed cells, nested arrays, and Unicode across bulk writes', () => {
        const target = { documentId: 'fake-excel', sheet: 'Sheet1', range: 'A1:B2' }
        const output = run([
          request('excel_read', target, 'before'),
          request('excel_write', { ...target, values: [[42, '原样文本'], [null, false]] }, 'write'),
          request('excel_read', target, 'after'),
        ], mockExcel)
        expect(output).toEqual([
          { id: 'before', ok: true, value: { ...target, values: [['中文', 12], [null, true]] } },
          { id: 'write', ok: true, value: { ...target, updatedCells: 4, saved: false } },
          { id: 'after', ok: true, value: { ...target, values: [[42, '原样文本'], [null, false]] } },
        ])
      })

      it('preserves timestamp text, control characters, and numeric cells without date coercion', () => {
        const target = { documentId: 'fake-excel', sheet: 'Sheet1', range: 'A1:N1' }
        const values = [[
          '2026-12-06T00:00:00Z', '2026-12-06T12:34:56.1234567+08:00', '/Date(0)/', '', '  ', '\u0001\t\n\r\u001f', '中文😀\u2028',
          0, 42, -12, 1.25, 1e-20, null, false,
        ]]
        const output = run([
          request('excel_write', { ...target, values }, 'write'),
          request('excel_read', target, 'read'),
        ], mockExcel)
        expect(output).toEqual([
          { id: 'write', ok: true, value: { ...target, updatedCells: 14, saved: false } },
          { id: 'read', ok: true, value: { ...target, values } },
        ])
      })

      it('keeps a one-column matrix and null cells when reading JSON arrays', () => {
        const target = { documentId: 'fake-excel', sheet: 'Sheet1', range: 'A1:A2' }
        const values = [['2026-12-06T12:34:56+08:00'], [null]]
        const output = run([
          request('excel_write', { ...target, values }, 'write'),
          request('excel_read', target, 'read'),
        ], mockExcel)
        expect(output).toEqual([
          { id: 'write', ok: true, value: { ...target, updatedCells: 2, saved: false } },
          { id: 'read', ok: true, value: { ...target, values } },
        ])
      })

      it('rejects empty or nonscalar cell arrays and unexpected JSON metadata', () => {
        const target = { documentId: 'missing', sheet: 'Sheet1', range: 'A1' }
        const output = run([
          request('excel_write', { ...target, values: [] }, 'empty'),
          request('excel_write', { ...target, values: [[]] }, 'empty-row'),
          request('excel_write', { ...target, values: [[[]]] }, 'array-cell'),
          request('excel_write', { ...target, values: [[{}]] }, 'object-cell'),
          { __type: 'unexpected', ...request('capabilities', {}, 'metadata') },
        ], mockRegistry)
        expect(output).toHaveLength(5)
        for (const response of output) expect(response).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_INVALID_ARGS' } })
      })

      it('rejects formula strings and malformed rectangles before touching Office', () => {
        const output = run([
          request('excel_write', { documentId: 'missing', sheet: 'Sheet1', range: 'A1', values: [[' \t=WEBSERVICE("example")']] }, 'formula'),
          request('excel_write', { documentId: 'missing', sheet: 'Sheet1', range: 'A1:B2', values: [[1, 2]] }, 'dimension'),
          request('excel_read', { documentId: 'missing', sheet: 'Sheet1', range: 'XFE1' }, 'bounds'),
          request('excel_read', { documentId: 'missing', sheet: 'Sheet1', range: 'A1:A200' }, 'budget'),
        ])
        expect(output).toHaveLength(4)
        for (const response of output) expect(response).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_INVALID_ARGS' } })
      })

      it('invalidates prior document references when that application is listed again', () => {
        const output = run([
          request('office_list', { application: 'excel' }, 'list'),
          request('excel_read', { documentId: 'fake-excel', sheet: 'Sheet1', range: 'A1' }, 'old'),
        ], mockExcel)
        expect(output[0]).toMatchObject({
          id: 'list', ok: true,
          value: { application: 'excel', documents: [{ name: 'Book1', path: null, saved: false }], truncated: false },
        })
        expect(output[0]).toHaveProperty('value.documents.0.id', expect.stringMatching(/^[0-9a-f-]{36}$/))
        expect(output[1]).toMatchObject({ id: 'old', ok: false, error: { code: 'WINDOWS_DESKTOP_STALE_DOCUMENT' } })
      })

      it('marks an exception during a write as an uncertain mutation', () => {
        const failingWrite = String.raw`
$fakeRange.PSObject.Properties.Remove('Value2')
$fakeRange | Add-Member -MemberType ScriptProperty -Name Value2 -Value { return 1 } -SecondValue { param($value) throw 'Simulated COM failure' }
`
        const output = run([request('excel_write', {
          documentId: 'fake-excel', sheet: 'Sheet1', range: 'A1', values: [[5]],
        })], mockExcel + failingWrite)
        expect(output[0]).toMatchObject({
          ok: false,
          error: { code: 'WINDOWS_DESKTOP_OPERATION_FAILED' },
        })
        expect(output[0]).toHaveProperty('error.message', expect.stringContaining('Changes may be partial or complete'))
      })

      it('saves Outlook timestamp text in an explicitly plain-text draft', () => {
        const mockOutlook = String.raw`
$fakeDraft = [pscustomobject]@{ BodyFormat = 2; Subject = ''; Body = ''; To = ''; EntryID = '' }
$fakeDraft | Add-Member -MemberType ScriptMethod -Name Save -Value {
    if ($this.BodyFormat -ne 1) { throw 'Draft still uses the default HTML format.' }
    if ($this.Subject -cne '2026-12-06T00:00:00Z' -or $this.Body -cne '2026-12-06T12:34:56.1234567+08:00') { throw 'Timestamp text changed.' }
    if ($this.To -cne 'recipient@example.test') { throw 'Recipient changed.' }
    $this.EntryID = 'plain-draft'
}
$fakeOutlook = [pscustomobject]@{ Draft = $fakeDraft }
$fakeOutlook | Add-Member -MemberType ScriptMethod -Name CreateItem -Value {
    param($type)
    if ($type -ne 0) { throw 'Expected a mail item.' }
    return $this.Draft
}
function Get-ActiveOffice($application) { return $fakeOutlook }
`
        const output = run([request('outlook_draft', {
          subject: '2026-12-06T00:00:00Z', body: '2026-12-06T12:34:56.1234567+08:00', to: 'recipient@example.test',
        })], mockOutlook)
        expect(output).toEqual([{ id: 'request', ok: true, value: { entryId: 'plain-draft', saved: true, sent: false } }])
      })

      it('bounds Word paragraph scanning and reports an incomplete outline', () => {
        const mockWord = String.raw`
$paragraph = [pscustomobject]@{ OutlineLevel = 1; Range = [pscustomobject]@{ Start = 0; End = 7; Text = 'Heading' } }
$body = [pscustomobject]@{ OutlineLevel = 10 }
$paragraphs = [pscustomobject]@{ Count = 3; Values = @($paragraph, $body, $paragraph) }
$paragraphs | Add-Member -MemberType ScriptMethod -Name Item -Value { param($index) return $this.Values[$index - 1] }
$book = [pscustomobject]@{ Name = 'Document1'; Paragraphs = $paragraphs }
$script:documents['fake-word'] = @{ application = 'word'; document = $book }
`
        const output = run([request('word_outline', { documentId: 'fake-word' }, 'outline', { ...limits, maxItems: 2 })], mockWord)
        expect(output).toEqual([{ id: 'outline', ok: true, value: { documentId: 'fake-word', headings: [{ level: 1, text: 'Heading' }], truncated: true } }])
      })

      it('counts complete UTF-8 responses and resumes after an oversized result', () => {
        const mockCim = String.raw`
function Get-CimInstance($ClassName, $Property) {
    return [pscustomobject]@{ Name = ('中文' * 1000); ProcessId = 2; ParentProcessId = 1; WorkingSetSize = 10 }
}
`
        const output = run([
          request('system_query', { query: 'processes' }, 'large', { ...limits, maxResultBytes: 512 }),
          request('capabilities', {}, 'next'),
        ], mockRegistry + mockCim)
        expect(output[0]).toMatchObject({ id: 'large', ok: false, error: { code: 'WINDOWS_DESKTOP_OUTPUT_LIMIT' } })
        expect(output[1]).toMatchObject({ id: 'next', ok: true })
      })

      it('rejects malformed clipboard payloads and nonlocal paths before opening the clipboard', () => {
        const output = run([
          request('clipboard_write', { format: 'html', html: '<p>unframed</p>', text: 'unframed' }, 'html'),
          request('clipboard_write', { format: 'files', paths: ['\\\\server\\share\\file.txt'] }, 'unc'),
          request('clipboard_write', { format: 'files', paths: ['C:\\file.txt:stream'] }, 'ads'),
          request('clipboard_write', { format: 'html', html: 'Version:1.0\0', text: 'NUL' }, 'nul'),
        ])
        expect(output).toHaveLength(4)
        for (const response of output) expect(response).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_INVALID_ARGS' } })
      })
    })
  }
})

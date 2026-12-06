import { spawnSync } from 'node:child_process'
import { win32 } from 'node:path'
import { describe, expect, it } from 'vitest'
import { WINDOWS_DESKTOP_SCRIPT } from '../src/script.ts'

const systemPowerShell = process.platform === 'win32'
  ? win32.join(process.env.SystemRoot ?? '', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : undefined
if (systemPowerShell !== undefined && !win32.isAbsolute(systemPowerShell)) {
  throw new Error('Windows desktop tests require SystemRoot to locate system Windows PowerShell 5.1.')
}
const executables = systemPowerShell === undefined ? ['pwsh'] : [systemPowerShell, 'pwsh.exe']
const available = executables.flatMap((executable) => {
  const probe = spawnSync(executable, [
    '-NoProfile', '-NonInteractive', '-Command', "$PSVersionTable.PSVersion.ToString(); (Get-Command ConvertFrom-Json).Parameters.ContainsKey('DateKind')",
  ], { encoding: 'utf8', timeout: 10_000 })
  if (probe.status !== 0) {
    if (executable !== systemPowerShell && probe.error !== undefined && 'code' in probe.error && probe.error.code === 'ENOENT') return []
    throw new Error(`Cannot run desktop worker tests with ${executable}: ${probe.stderr}`, { cause: probe.error })
  }
  const [version, dateKind] = probe.stdout.trim().split(/\r?\n/u)
  if (executable === systemPowerShell && !/^5\.1(?:\.|$)/u.test(version ?? '')) {
    throw new Error('System Windows PowerShell must report version 5.1 for desktop compatibility tests.')
  }
  const parsers = dateKind === 'True' ? ['automatic', 'framework'] as const : ['automatic'] as const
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
$fakeRange = [pscustomobject]@{ Value2 = $grid; MergeCells = $false }
$fakeSheet = [pscustomobject]@{ Target = $fakeRange }
$fakeSheet | Add-Member -MemberType ScriptMethod -Name Range -Value { param($name) return $this.Target }
$fakeSheets = [pscustomobject]@{ Sheet = $fakeSheet }
$fakeSheets | Add-Member -MemberType ScriptMethod -Name Item -Value { param($name) return $this.Sheet }
$fakeBook = [pscustomobject]@{ Name = 'Book1'; Path = ''; FullName = 'Book1'; Saved = $false; ReadOnly = $false; Worksheets = $fakeSheets }
$fakeBooks = [pscustomobject]@{ Count = 1; Book = $fakeBook }
$fakeBooks | Add-Member -MemberType ScriptMethod -Name Item -Value { param($index) return $this.Book }
$fakeOffice = [pscustomobject]@{ Workbooks = $fakeBooks }
function Get-ActiveOffice($application) { return $fakeOffice }
$script:documents['fake-excel'] = @{ application = 'excel'; document = $fakeBook }
`

function request(operation: string, args: object, id = 'request', requestLimits = limits): object {
  return { id, operation, args, limits: requestLimits }
}

function replaceExternalCalls(replacements: readonly (readonly [string, string])[]): string {
  let script = WINDOWS_DESKTOP_SCRIPT
  for (const [original, replacement] of replacements) {
    if (!script.includes(original)) throw new Error(`External worker call was not found: ${original}`)
    script = script.replace(original, replacement)
  }
  return script
}

function runWorker(
  executable: string, parser: 'automatic' | 'framework', requests: readonly unknown[], mocks = '', source = WINDOWS_DESKTOP_SCRIPT,
): unknown[] {
  // Only external OS/Office APIs and cmdlet capabilities are replaced;
  // both JSON readers, dispatch, validation, and document retention remain real.
  const capability = parser === 'framework'
    ? "function Get-Command($Name) { if ($Name -cne 'ConvertFrom-Json') { throw 'Unexpected command probe.' }; return [pscustomobject]@{ Parameters = @{} } }\n"
    : ''
  const script = capability + source.replace('# JSONL request loop.', `${mocks}\n# JSONL request loop.`)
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
      const run = (requests: readonly unknown[], mocks = '', source = WINDOWS_DESKTOP_SCRIPT): unknown[] => runWorker(executable, parser, requests, mocks, source)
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

      it.each([
        ['read-only workbooks', '$fakeBook.ReadOnly = $true'],
        ['merged ranges', '$fakeRange.MergeCells = $true'],
        ['partly merged ranges', '$fakeRange.MergeCells = $null'],
      ])('rejects %s before assigning cell values', (_name, state) => {
        const target = { documentId: 'fake-excel', sheet: 'Sheet1', range: 'A1:B2' }
        const output = run([
          request('excel_write', { ...target, values: [[1, 2], [3, 4]] }, 'write'),
          request('excel_read', target, 'unchanged'),
        ], `${mockExcel}\n${state}`)
        expect(output[0]).toMatchObject({ id: 'write', ok: false, error: { code: 'WINDOWS_DESKTOP_INVALID_ARGS' } })
        expect(output[0]).not.toHaveProperty('error.message', expect.stringContaining('Changes may be partial'))
        expect(output[1]).toEqual({ id: 'unchanged', ok: true, value: { ...target, values: [['中文', 12], [null, true]] } })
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

      it('keeps complete Unicode characters at the Word text limit', () => {
        const mockWord = String.raw`
$paragraph = [pscustomobject]@{ OutlineLevel = 1 }
$paragraph | Add-Member -MemberType ScriptProperty -Name Range -Value {
    $range = [pscustomobject]@{ Start = 0; End = 4; Source = 'A😀Z' }
    $range | Add-Member -MemberType ScriptProperty -Name Text -Value { return $this.Source.Substring($this.Start, $this.End - $this.Start) }
    return $range
}
$paragraphs = [pscustomobject]@{ Count = 1; Paragraph = $paragraph }
$paragraphs | Add-Member -MemberType ScriptMethod -Name Item -Value { param($index) return $this.Paragraph }
$script:documents['fake-word'] = @{ application = 'word'; document = [pscustomobject]@{ Name = 'Document1'; Paragraphs = $paragraphs } }
`
        const output = run([
          request('word_outline', { documentId: 'fake-word' }, 'limited', { ...limits, maxTextChars: 2 }),
          request('word_outline', { documentId: 'fake-word' }, 'complete', { ...limits, maxTextChars: 4 }),
        ], mockWord)
        expect(output).toEqual([
          { id: 'limited', ok: true, value: { documentId: 'fake-word', headings: [{ level: 1, text: 'A' }], truncated: true } },
          { id: 'complete', ok: true, value: { documentId: 'fake-word', headings: [{ level: 1, text: 'A😀Z' }], truncated: false } },
        ])
      })

      it('keeps complete Unicode characters in bounded foreground titles', () => {
        const source = replaceExternalCalls([
          ['[DllImport("user32.dll")]\n    private static extern IntPtr GetForegroundWindow();', 'private static IntPtr GetForegroundWindow() { return new IntPtr(123); }'],
          ['[DllImport("user32.dll", CharSet = CharSet.Unicode)]\n    private static extern int GetWindowTextLengthW(IntPtr window);', 'private static int GetWindowTextLengthW(IntPtr window) { return 4; }'],
          ['[DllImport("user32.dll", CharSet = CharSet.Unicode)]\n    private static extern int GetWindowTextW(IntPtr window, StringBuilder text, int count);', 'private static int GetWindowTextW(IntPtr window, StringBuilder text, int count) { text.Append("A😀Z".Substring(0, Math.Min(4, count - 1))); return text.Length; }'],
          ['[DllImport("user32.dll")]\n    private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);', 'private static uint GetWindowThreadProcessId(IntPtr window, out uint processId) { processId = 42; return 1; }'],
        ])
        const output = run([
          request('system_query', { query: 'foreground' }, 'limited', { ...limits, maxTextChars: 2 }),
          request('system_query', { query: 'foreground' }, 'complete', { ...limits, maxTextChars: 4 }),
        ], '', source)
        expect(output).toEqual([
          { id: 'limited', ok: true, value: { query: 'foreground', items: [{ windowHandle: '123', processId: 42, title: 'A', titleTruncated: true }], truncated: true } },
          { id: 'complete', ok: true, value: { query: 'foreground', items: [{ windowHandle: '123', processId: 42, title: 'A😀Z', titleTruncated: false }], truncated: false } },
        ])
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
          request('clipboard_write', { format: 'files', paths: ['C:\\folder\\..\\file.txt'] }, 'parent'),
          request('clipboard_write', { format: 'files', paths: ['C:\\folder.\\file.txt'] }, 'ambiguous'),
          request('clipboard_write', { format: 'files', paths: ['C:\\NUL.txt'] }, 'device'),
        ])
        expect(output).toHaveLength(7)
        for (const response of output) expect(response).toMatchObject({ ok: false, error: { code: 'WINDOWS_DESKTOP_INVALID_ARGS' } })
      })

      it('checks drive and path components before following clipboard file paths', () => {
        const source = replaceExternalCalls([
          ['[IO.Path]::GetFullPath($normalized)', '(Get-TestFullPath $normalized)'],
          ['New-Object IO.DriveInfo($fullPath.Substring(0, 3))', 'Get-TestDrive ($fullPath.Substring(0, 3))'],
          ['[IO.Path]::Combine($cursor, $segment)', '(Join-TestPath $cursor $segment)'],
          ['[IO.File]::GetAttributes($cursor)', '(Get-TestAttributes $cursor)'],
          ['[IO.File]::Exists($fullPath)', '(Test-TestFile $fullPath)'],
        ])
        const mockFiles = String.raw`
$script:pathCalls = New-Object 'System.Collections.Generic.List[string]'
function Get-TestFullPath($path) { $script:pathCalls.Clear(); return $path }
function Get-TestDrive($root) {
    $script:pathCalls.Add('drive:' + $root)
    $kind = [IO.DriveType]::Fixed
    if ($root -eq 'Z:\') { $kind = [IO.DriveType]::Network }
    if ($root -eq 'U:\') { $kind = [IO.DriveType]::Unknown }
    return [pscustomobject]@{ DriveType = $kind }
}
function Join-TestPath($parent, $name) { return $parent.TrimEnd([char]'\') + '\' + $name }
function Get-TestAttributes($path) {
    $script:pathCalls.Add('attributes:' + $path)
    if ($path -in @('C:\junction', 'C:\files\link.txt')) { return [IO.FileAttributes]::ReparsePoint }
    return [IO.FileAttributes]::Normal
}
function Test-TestFile($path) { $script:pathCalls.Add('exists:' + $path); return $true }
function Get-CimInstance($ClassName, $Property) {
    foreach ($call in $script:pathCalls) { [pscustomobject]@{ Name = $call; ProcessId = 1; ParentProcessId = 0; WorkingSetSize = 0 } }
}
$local = Get-DesktopClipboardPath 'C:/files/local.txt' 1000
if ($local -cne 'C:\files\local.txt') { throw 'Local path normalization changed.' }
if (($script:pathCalls -join '|') -cne 'drive:C:\|attributes:C:\|attributes:C:\files|attributes:C:\files\local.txt|exists:C:\files\local.txt') { throw 'Local path checks ran out of order.' }
`
        const paths = ['Z:\\remote.txt', 'U:\\unknown.txt', 'C:\\junction\\remote.txt', 'C:\\files\\link.txt']
        const output = run(paths.flatMap((path, index) => [
          request('clipboard_write', { format: 'files', paths: [path] }, `reject-${index}`),
          request('system_query', { query: 'processes' }, `trace-${index}`),
        ]), mockFiles, source)
        const traces = [
          ['drive:Z:\\'], ['drive:U:\\'],
          ['drive:C:\\', 'attributes:C:\\', 'attributes:C:\\junction'],
          ['drive:C:\\', 'attributes:C:\\', 'attributes:C:\\files', 'attributes:C:\\files\\link.txt'],
        ]
        for (const [index, calls] of traces.entries()) {
          expect(output[index * 2]).toMatchObject({ id: `reject-${index}`, ok: false, error: { code: 'WINDOWS_DESKTOP_INVALID_ARGS' } })
          expect(output[index * 2 + 1]).toMatchObject({ id: `trace-${index}`, ok: true, value: { items: calls.map(name => ({ name })) } })
        }
      })
    })
  }
})

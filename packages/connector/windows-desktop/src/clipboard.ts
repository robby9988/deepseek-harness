/** UTF-8 byte offsets required by the Windows HTML clipboard format. */

/**
 * Wrap an HTML fragment in CF_HTML, with offsets measured from the first header byte.
 * @param fragment - HTML fragment without clipboard framing.
 * @returns the complete HTML Format payload, preserving multibyte text.
 */
export function buildHtmlClipboard(fragment: string): string {
  const before = '<html><body><!--StartFragment-->'
  const after = '<!--EndFragment--></body></html>'
  const header = (startHtml: number, endHtml: number, startFragment: number, endFragment: number): string =>
    'Version:1.0\r\n'
    + `StartHTML:${String(startHtml).padStart(10, '0')}\r\n`
    + `EndHTML:${String(endHtml).padStart(10, '0')}\r\n`
    + `StartFragment:${String(startFragment).padStart(10, '0')}\r\n`
    + `EndFragment:${String(endFragment).padStart(10, '0')}\r\n`
  const startHtml = Buffer.byteLength(header(0, 0, 0, 0), 'utf8')
  const startFragment = startHtml + Buffer.byteLength(before, 'utf8')
  const endFragment = startFragment + Buffer.byteLength(fragment, 'utf8')
  const endHtml = endFragment + Buffer.byteLength(after, 'utf8')
  return header(startHtml, endHtml, startFragment, endFragment) + before + fragment + after
}

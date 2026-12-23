/** Keep the HTTP header ASCII while preserving the original UTF-8 filename for downloads. */
export function contentDisposition(name: string, disposition: 'attachment' | 'inline' = 'attachment'): string {
  const ascii = name
    .replace(/[^\x20-\x7E]+/g, '_')
    .replace(/["\\]/g, '_')
    .slice(0, 120) || 'artifact'
  // encodeURIComponent leaves these four characters unescaped, unlike RFC 5987 attr-char.
  const encoded = encodeURIComponent(name.toWellFormed()).replace(/['()*]/g, char =>
    '%' + char.charCodeAt(0).toString(16).toUpperCase(),
  )
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

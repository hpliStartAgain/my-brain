import { getVaultGraph } from "../lib/vault"

const SITE_URL = "https://ting.is-a.dev"

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
}

function absoluteUrl(pathname: string): string {
  return new URL(pathname, SITE_URL).toString()
}

export function GET() {
  const graph = getVaultGraph()
  const entries: string[] = []

  const add = (pathname: string, lastmod?: string) => {
    entries.push(`  <url>
    <loc>${xmlEscape(absoluteUrl(pathname))}</loc>${lastmod ? `\n    <lastmod>${xmlEscape(lastmod)}</lastmod>` : ""}
  </url>`)
  }

  add("/")
  add("/roadmap")

  for (const note of graph.notes) {
    if (note.isHome) continue
    add(note.href, note.date)
  }

  for (const folder of graph.folders.values()) {
    if (!folder.slug) continue
    add(folder.href)
  }

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries.join("\n")}
</urlset>`

  return new Response(xml, {
    headers: { "Content-Type": "application/xml; charset=utf-8" },
  })
}

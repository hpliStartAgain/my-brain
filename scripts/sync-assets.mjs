import fs from "node:fs"
import path from "node:path"

const ROOT = process.cwd()
const CONTENT_DIR = path.join(ROOT, "content")
const TARGET_DIR = path.join(ROOT, "public", "_vault-assets")
const WEBP_MIN_BYTES = 120 * 1024
const WEBP_QUALITY = 82
const CONCURRENCY = 6

const IGNORED_DIRS = new Set([
  "private",
  "templates",
  ".obsidian",
  "工作管理",
  "Template",
  "电子书",
  ".claude",
  ".claudian",
  ".smtcmp_json_db",
  ".git",
])

const ASSET_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".avif",
  ".bmp",
  ".ico",
  ".pdf",
])
const WEBP_EXTS = new Set([".png", ".jpg", ".jpeg"])

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function isIgnoredName(name) {
  return (name.startsWith(".") && name !== ".well-known") || IGNORED_DIRS.has(name)
}

function walkFiles(dir, relBase = "", out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (isIgnoredName(entry.name)) continue
    const absPath = path.join(dir, entry.name)
    const relPath = relBase ? `${relBase}/${entry.name}` : entry.name
    if (entry.isDirectory()) walkFiles(absPath, relPath, out)
    else if (entry.isFile()) out.push({ absPath, relPath, name: entry.name })
  }
  return out
}

function normalizeRelPath(value) {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/")
}

function stripCodeBlocks(markdown) {
  const lines = markdown.split(/\r?\n/)
  const out = []
  let inFence = false
  let fenceMarker = ""
  for (const line of lines) {
    const fence = line.match(/^\s*(`{3,}|~{3,})/)
    if (fence) {
      const marker = fence[1][0]
      if (!inFence) {
        inFence = true
        fenceMarker = marker
      } else if (marker === fenceMarker) {
        inFence = false
      }
      continue
    }
    if (!inFence) out.push(line.replace(/`[^`\n]*`/g, ""))
  }
  return out.join("\n")
}

function cleanTarget(raw) {
  let value = String(raw || "").trim()
  if (!value) return ""
  value = value.split("|")[0].trim()
  if (value.startsWith("<") && value.endsWith(">")) value = value.slice(1, -1)
  value = value.replace(/^['"]|['"]$/g, "").trim()
  if (!value || /^(?:https?:)?\/\//i.test(value) || value.startsWith("data:")) return ""
  const titleMatch = value.match(/^(\S+)\s+['"][^'"]*['"]$/)
  if (titleMatch) value = titleMatch[1]
  value = value.split("#")[0].split("?")[0]
  try {
    value = decodeURIComponent(value)
  } catch {}
  return normalizeRelPath(value)
}

function extractAssetTargets(markdown) {
  const text = stripCodeBlocks(markdown)
  const targets = []
  const patterns = [
    /!\[\[([^\]\n]+)\]\]/g,
    /!\[[^\]\n]*\]\(([^)\n]+)\)/g,
    /<img\b[^>]*?\bsrc=["']([^"'\n]+)["'][^>]*>/gi,
  ]
  for (const re of patterns) {
    for (const match of text.matchAll(re)) {
      const clean = cleanTarget(match[1])
      if (clean) targets.push(clean)
    }
  }
  return targets
}

function buildInventory(files) {
  const assets = files.filter((f) => ASSET_EXTS.has(path.extname(f.name).toLowerCase()))
  const byRel = new Map()
  const byBase = new Map()
  for (const asset of assets) {
    const rel = normalizeRelPath(asset.relPath)
    byRel.set(rel, asset)
    byRel.set(rel.toLowerCase(), asset)
    const base = asset.name
    const add = (key) => {
      const list = byBase.get(key) ?? []
      list.push(asset)
      byBase.set(key, list)
    }
    add(base)
    if (base.toLowerCase() !== base) add(base.toLowerCase())
  }
  return { assets, byRel, byBase }
}

function resolveReferencedAsset(clean, fromFolder, inventory) {
  const candidates = []
  if (fromFolder) {
    candidates.push(normalizeRelPath(path.posix.normalize(`${fromFolder}/${clean}`)))
    candidates.push(normalizeRelPath(path.posix.normalize(`${fromFolder}/images/${clean}`)))
  }
  candidates.push(normalizeRelPath(clean))
  for (const candidate of candidates) {
    const hit = inventory.byRel.get(candidate) ?? inventory.byRel.get(candidate.toLowerCase())
    if (hit) return hit
  }

  const base = path.posix.basename(clean)
  const hits = inventory.byBase.get(base) ?? inventory.byBase.get(base.toLowerCase()) ?? []
  if (hits.length > 0) {
    if (fromFolder) {
      const sameFolder = hits.find((h) => normalizeRelPath(h.relPath).startsWith(`${fromFolder}/`))
      if (sameFolder) return sameFolder
      const sameDomain = hits.find((h) => normalizeRelPath(h.relPath).startsWith(`${fromFolder.split("/")[0]}/`))
      if (sameDomain) return sameDomain
    }
    return hits[0]
  }
  return null
}

function collectReferencedAssets(files, inventory) {
  const referenced = new Map()
  const missing = []
  for (const file of files) {
    if (!file.name.toLowerCase().endsWith(".md")) continue
    const markdown = fs.readFileSync(file.absPath, "utf-8")
    const rel = normalizeRelPath(file.relPath)
    const fromFolder = path.posix.dirname(rel) === "." ? "" : path.posix.dirname(rel)
    for (const target of extractAssetTargets(markdown)) {
      const hit = resolveReferencedAsset(target, fromFolder, inventory)
      if (hit) referenced.set(normalizeRelPath(hit.relPath), hit)
      else missing.push({ from: rel, target })
    }
  }
  return { referenced, missing }
}

function linkOrCopy(src, dest) {
  ensureDir(path.dirname(dest))
  try {
    if (fs.existsSync(dest)) {
      const sStat = fs.statSync(src)
      const dStat = fs.statSync(dest)
      if (sStat.ino === dStat.ino || (sStat.size === dStat.size && sStat.mtimeMs <= dStat.mtimeMs)) return "skipped"
      fs.unlinkSync(dest)
    }
    try {
      fs.linkSync(src, dest)
      return "linked"
    } catch {
      fs.copyFileSync(src, dest)
      return "copied"
    }
  } catch (err) {
    console.warn(`[sync-assets] Failed to sync ${src}:`, err instanceof Error ? err.message : err)
    return "error"
  }
}

async function loadSharp() {
  try {
    const mod = await import("sharp")
    return mod.default ?? mod
  } catch {
    return null
  }
}

async function convertWithConcurrency(items, worker) {
  let index = 0
  const results = []
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      while (index < items.length) {
        const item = items[index++]
        results.push(await worker(item))
      }
    }),
  )
  return results
}

function outputRelForAsset(asset, sharpAvailable) {
  const rel = normalizeRelPath(asset.relPath)
  const ext = path.extname(rel).toLowerCase()
  const size = fs.statSync(asset.absPath).size
  const convert = sharpAvailable && WEBP_EXTS.has(ext) && size > WEBP_MIN_BYTES
  return { rel, ext, size, convert, outputRel: convert ? rel.slice(0, -ext.length) + ".webp" : rel }
}

function listTargetFiles(dir, relBase = "", out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absPath = path.join(dir, entry.name)
    const relPath = relBase ? `${relBase}/${entry.name}` : entry.name
    if (entry.isDirectory()) listTargetFiles(absPath, relPath, out)
    else if (entry.isFile()) out.push({ absPath, relPath })
  }
  return out
}

function removeEmptyDirs(dir) {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) removeEmptyDirs(path.join(dir, entry.name))
  }
  if (dir !== TARGET_DIR && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir)
}

const t0 = Date.now()
ensureDir(TARGET_DIR)

// KaTeX is served as a static opt-in asset so only math-heavy pages download its CSS/fonts.
const KATEX_DIST = path.join(ROOT, "node_modules", "katex", "dist")
const KATEX_PUBLIC = path.join(ROOT, "public", "katex")
if (fs.existsSync(path.join(KATEX_DIST, "katex.min.css"))) {
  ensureDir(KATEX_PUBLIC)
  fs.copyFileSync(path.join(KATEX_DIST, "katex.min.css"), path.join(KATEX_PUBLIC, "katex.min.css"))
  if (fs.existsSync(path.join(KATEX_DIST, "fonts"))) {
    fs.cpSync(path.join(KATEX_DIST, "fonts"), path.join(KATEX_PUBLIC, "fonts"), { recursive: true })
  }
}
const files = walkFiles(CONTENT_DIR)
const inventory = buildInventory(files)
const { referenced, missing } = collectReferencedAssets(files, inventory)
const sharp = await loadSharp()
const sharpAvailable = Boolean(sharp)

const jobs = Array.from(referenced.values()).map((asset) => outputRelForAsset(asset, sharpAvailable))
const expectedOutputs = new Set()
const stats = {
  linked: 0,
  copied: 0,
  skipped: 0,
  errors: 0,
  webpGenerated: 0,
  webpCached: 0,
  webpFailed: 0,
  orphansRemoved: 0,
  sourceBytes: 0,
  outputBytes: 0,
}

const conversions = []
for (const job of jobs) {
  stats.sourceBytes += job.size
  expectedOutputs.add(job.outputRel)
  const src = path.join(CONTENT_DIR, job.rel)
  const dest = path.join(TARGET_DIR, job.outputRel)
  if (job.convert) conversions.push({ ...job, src, dest })
  else {
    const result = linkOrCopy(src, dest)
    if (result === "error") stats.errors++
    else stats[result]++
  }
}

const conversionResults = await convertWithConcurrency(conversions, async (job) => {
  ensureDir(path.dirname(job.dest))
  try {
    if (fs.existsSync(job.dest) && fs.statSync(job.dest).mtimeMs >= fs.statSync(job.src).mtimeMs) {
      return { ...job, result: "cached" }
    }
    await sharp(job.src).webp({ quality: WEBP_QUALITY }).toFile(job.dest)
    return { ...job, result: "generated" }
  } catch (err) {
    console.warn(`[sync-assets] WebP conversion failed for ${job.rel}:`, err instanceof Error ? err.message : err)
    return { ...job, result: "failed" }
  }
})

for (const result of conversionResults) {
  if (result.result === "generated") stats.webpGenerated++
  else if (result.result === "cached") stats.webpCached++
  else {
    stats.webpFailed++
    // Conversion failure keeps the site correct by falling back to the original asset.
    const originalRel = result.rel
    const originalDest = path.join(TARGET_DIR, originalRel)
    expectedOutputs.add(originalRel)
    const syncResult = linkOrCopy(result.src, originalDest)
    if (syncResult === "error") stats.errors++
    else stats[syncResult]++
  }
}

for (const file of listTargetFiles(TARGET_DIR)) {
  const rel = normalizeRelPath(file.relPath)
  if (!expectedOutputs.has(rel)) {
    try {
      fs.unlinkSync(file.absPath)
      stats.orphansRemoved++
    } catch {}
  }
}
removeEmptyDirs(TARGET_DIR)

for (const rel of expectedOutputs) {
  const abs = path.join(TARGET_DIR, rel)
  if (fs.existsSync(abs)) stats.outputBytes += fs.statSync(abs).size
}

if (missing.length > 0) {
  console.warn(`[sync-assets] ${missing.length} referenced asset(s) could not be resolved (first 10):`)
  for (const item of missing.slice(0, 10)) console.warn(`  - ${item.from}: ${item.target}`)
}

const ms = Date.now() - t0
console.log(
  `[sync-assets] Referenced ${referenced.size}/${inventory.assets.length} assets in ${ms}ms ` +
    `(linked: ${stats.linked}, copied: ${stats.copied}, cached: ${stats.skipped}, errors: ${stats.errors}); ` +
    `WebP generated: ${stats.webpGenerated}, cached: ${stats.webpCached}, failed: ${stats.webpFailed}; ` +
    `orphans removed: ${stats.orphansRemoved}; output ${(stats.outputBytes / 1024 / 1024).toFixed(1)} MiB from referenced source ${(stats.sourceBytes / 1024 / 1024).toFixed(1)} MiB`,
)
if (!sharpAvailable) console.warn("[sync-assets] sharp is unavailable; original raster assets were synced without WebP variants")

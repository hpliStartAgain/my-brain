import { getReadSlugs } from "./reading-tracker"

interface MetaDoc {
  slug: string
  href: string
  title: string
  domain: string
  column: string
  tags: string[]
  summary: string
  date?: string
  readingMinutes?: number
}

interface SearchHit {
  href: string
  title: string
  sub: string
  excerpt: string
  domain?: string
  readingMinutes?: number
  slug?: string
}

let pagefindMod: any = null
let pagefindChecked = false
let metaDocs: MetaDoc[] | null = null

async function getPagefind() {
  if (pagefindChecked) return pagefindMod
  pagefindChecked = true
  try {
    const pfUrl = "/pagefind/pagefind.js"
    pagefindMod = await import(/* @vite-ignore */ pfUrl)
    await pagefindMod.options({ excerptLength: 22 })
  } catch {
    pagefindMod = null
  }
  return pagefindMod
}

async function getMetaDocs(): Promise<MetaDoc[]> {
  if (metaDocs) return metaDocs
  try {
    const res = await fetch("/search-meta.json")
    metaDocs = (await res.json()) as MetaDoc[]
  } catch {
    metaDocs = []
  }
  return metaDocs
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

function normalizeHref(href: string): string {
  let clean = href.replace(/\/index\.html$/, "").replace(/\.html$/, "").replace(/\/$/, "")
  try {
    clean = decodeURIComponent(clean)
  } catch {}
  return clean
}

function renderResults(container: HTMLElement, hits: SearchHit[], query: string) {
  if (hits.length === 0) {
    container.innerHTML = `<div class="search-empty">${
      query
        ? `没有找到与「${escapeHtml(query)}」相关的内容`
        : "输入关键词检索 1,200+ 篇专栏正文、标题或标签"
    }</div>`
    return
  }

  const readSet = getReadSlugs()
  container.innerHTML = hits
    .map((hit, idx) => {
      const isRead = hit.slug ? readSet.has(hit.slug) : false
      const metaBits = [
        hit.sub,
        hit.readingMinutes ? `${hit.readingMinutes} 分钟` : "",
        isRead ? "✓ 已读" : "",
      ].filter(Boolean)
      return `
      <a class="search-result-item${idx === 0 ? " is-selected" : ""}${isRead ? " is-read" : ""}" href="${escapeHtml(hit.href)}">
        <div class="search-result-title">${escapeHtml(hit.title)}${isRead ? '<span class="search-read-badge">✓</span>' : ""}</div>
        ${metaBits.length ? `<div class="search-result-sub">${escapeHtml(metaBits.join(" · "))}</div>` : ""}
        ${hit.excerpt ? `<div class="search-result-excerpt">${hit.excerpt}</div>` : ""}
      </a>`
    })
    .join("")
}

function getRecentReading() {
  try {
    const raw = localStorage.getItem("ting-scroll-pos")
    const parsed = raw ? JSON.parse(raw) : {}
    if (!parsed || typeof parsed !== "object") return []
    return Object.entries(parsed as Record<string, { pct?: number; ts?: number }>)
      .filter(([, rec]) => (rec?.pct ?? 0) >= 5 && (rec?.pct ?? 100) <= 92)
      .sort(([, a], [, b]) => (b?.ts ?? 0) - (a?.ts ?? 0))
      .slice(0, 3)
  } catch {
    return []
  }
}

async function renderEmptyState(
  container: HTMLElement,
  input: HTMLInputElement,
  runSearch: () => void,
) {
  const docs = await getMetaDocs()
  const bySlug = new Map(docs.map((d) => [d.slug, d]))
  const recents = getRecentReading()
    .map(([slug, rec]) => ({ doc: bySlug.get(slug), pct: Math.round(rec.pct ?? 0) }))
    .filter((x): x is { doc: MetaDoc; pct: number } => Boolean(x.doc))

  const tagCounts = new Map<string, number>()
  for (const doc of docs) {
    for (const tag of doc.tags) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1)
  }
  const hotTags = Array.from(tagCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)

  const parts: string[] = []
  if (recents.length > 0) {
    parts.push(
      `<div class="search-quick-block"><div class="search-quick-title">继续阅读</div><div class="search-quick-list">${recents
        .map(
          ({
            doc,
            pct,
          }) => `<a class="search-result-item search-quick-link" href="${escapeHtml(doc.href)}">
          <div class="search-result-title">${escapeHtml(doc.title)}</div>
          <div class="search-result-sub">${escapeHtml(doc.column || doc.domain)} · 已读 ${pct}%</div>
        </a>`,
        )
        .join("")}</div></div>`,
    )
  }
  if (hotTags.length > 0) {
    parts.push(
      `<div class="search-quick-block"><div class="search-quick-title">热门标签</div><div class="search-hot-tags">${hotTags
        .map(
          ([tag, count]) =>
            `<button type="button" class="search-hot-tag" data-search-term="${escapeHtml(tag)}">#${escapeHtml(tag)} <span>${count}</span></button>`,
        )
        .join("")}</div></div>`,
    )
  }
  if (parts.length === 0) {
    container.innerHTML = `<div class="search-empty">输入关键词检索 1,200+ 篇专栏正文、标题或标签</div>`
    return
  }

  container.innerHTML = `<div class="search-quick-wrap">${parts.join("")}</div>`
  container.querySelectorAll<HTMLButtonElement>("[data-search-term]").forEach((btn) => {
    btn.addEventListener("click", () => {
      input.value = btn.dataset.searchTerm ?? ""
      input.focus()
      runSearch()
    })
  })
}

export function initSearchModal(signal: AbortSignal) {
  const modal = document.getElementById("search-modal")
  const input = document.getElementById("search-input") as HTMLInputElement | null
  const resultsEl = document.getElementById("search-results")
  const triggerBtn = document.getElementById("search-trigger-btn")
  if (!modal || !input || !resultsEl) return

  let debounceTimer: number | undefined
  let activeIndex = 0
  let activeDomain = ""
  const domainChips = Array.from(modal.querySelectorAll<HTMLButtonElement>("[data-search-domain]"))

  signal.addEventListener("abort", () => {
    window.clearTimeout(debounceTimer)
    document.body.style.overflow = ""
  })

  const showEmptyState = () => {
    void renderEmptyState(resultsEl, input, () => void runSearch(input.value))
  }

  const open = () => {
    modal.hidden = false
    document.body.style.overflow = "hidden"
    input.focus()
    input.select()
    void getPagefind()
    void getMetaDocs()
    if (!input.value.trim()) showEmptyState()
  }

  const close = () => {
    modal.hidden = true
    document.body.style.overflow = ""
  }

  triggerBtn?.addEventListener("click", open, { signal })
  modal.addEventListener(
    "click",
    (e) => {
      if (e.target === modal) close()
    },
    { signal },
  )

  domainChips.forEach((chip) => {
    chip.addEventListener(
      "click",
      () => {
        activeDomain = chip.dataset.searchDomain ?? ""
        domainChips.forEach((x) => x.classList.toggle("is-active", x === chip))
        void runSearch(input.value)
      },
      { signal },
    )
  })

  resultsEl.addEventListener(
    "click",
    (e) => {
      if ((e.target as HTMLElement).closest(".search-result-item")) close()
    },
    { signal },
  )

  window.addEventListener(
    "keydown",
    (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault()
        if (modal.hidden) open()
        else close()
        return
      }
      if (modal.hidden) return
      if (e.key === "Escape") {
        close()
        return
      }

      const items = Array.from(resultsEl.querySelectorAll<HTMLAnchorElement>(".search-result-item"))
      if (items.length === 0) return

      if (e.key === "ArrowDown") {
        e.preventDefault()
        activeIndex = (activeIndex + 1) % items.length
        items.forEach((el, i) => el.classList.toggle("is-selected", i === activeIndex))
        items[activeIndex]?.scrollIntoView({ block: "nearest" })
      } else if (e.key === "ArrowUp") {
        e.preventDefault()
        activeIndex = (activeIndex - 1 + items.length) % items.length
        items.forEach((el, i) => el.classList.toggle("is-selected", i === activeIndex))
        items[activeIndex]?.scrollIntoView({ block: "nearest" })
      } else if (e.key === "Enter") {
        const target = items[activeIndex]
        if (target) {
          e.preventDefault()
          close()
          target.click()
        }
      }
    },
    { signal },
  )

  const runSearch = async (query: string) => {
    const q = query.trim()
    activeIndex = 0
    if (!q) {
      showEmptyState()
      return
    }

    const docs = await getMetaDocs()
    const byHref = new Map(docs.map((d) => [normalizeHref(d.href), d]))
    const enrich = (href: string) => byHref.get(normalizeHref(href))

    const pf = await getPagefind()
    if (pf) {
      const res = await pf.search(q)
      const top = await Promise.all(
        res.results.slice(0, activeDomain ? 40 : 14).map((r: any) => r.data()),
      )
      const hits: SearchHit[] = top
        .map((d: any) => {
          const meta = enrich(d.url)
          return {
            href: d.url,
            title: d.meta?.title || meta?.title || d.url,
            sub: d.meta?.column || meta?.column || "",
            excerpt: d.excerpt || "",
            domain: meta?.domain,
            readingMinutes: meta?.readingMinutes,
            slug: meta?.slug,
          }
        })
        .filter((hit) => !activeDomain || hit.domain === activeDomain)
        .slice(0, 14)
      renderResults(resultsEl, hits, q)
      return
    }

    // Fallback for astro dev before pagefind index exists
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean)
    const scored = docs
      .filter((doc) => !activeDomain || doc.domain === activeDomain)
      .map((doc) => {
        const titleL = doc.title.toLowerCase()
        const colL = doc.column.toLowerCase()
        const tagL = doc.tags.join(" ").toLowerCase()
        const sumL = doc.summary.toLowerCase()
        let score = 0
        for (const t of terms) {
          if (titleL.includes(t)) score += 10
          else if (tagL.includes(t)) score += 5
          else if (colL.includes(t)) score += 3
          else if (sumL.includes(t)) score += 2
          else return null
        }
        return { doc, score }
      })
      .filter((x): x is { doc: MetaDoc; score: number } => x !== null)
      .sort((a, b) => b.score - a.score)
      .slice(0, 16)

    renderResults(
      resultsEl,
      scored.map(({ doc }) => ({
        href: doc.href,
        title: doc.title,
        sub: doc.column,
        excerpt: escapeHtml(doc.summary),
        domain: doc.domain,
        readingMinutes: doc.readingMinutes,
        slug: doc.slug,
      })),
      q,
    )
  }

  input.addEventListener(
    "input",
    () => {
      window.clearTimeout(debounceTimer)
      debounceTimer = window.setTimeout(() => {
        void runSearch(input.value)
      }, 110)
    },
    { signal },
  )
}

export function initReadingPrefs(signal: AbortSignal) {
  const root = document.documentElement

  const themeBtn = document.getElementById("theme-toggle-btn")
  themeBtn?.addEventListener(
    "click",
    () => {
      const current = root.getAttribute("data-theme") === "dark" ? "dark" : "light"
      const next = current === "dark" ? "light" : "dark"
      root.setAttribute("data-theme", next)
      localStorage.setItem("ting-theme", next)
      window.dispatchEvent(new CustomEvent("theme-change", { detail: { theme: next } }))
    },
    { signal },
  )

  const focusBtn = document.getElementById("focus-toggle-btn")
  const syncFocusBtn = () => {
    const isFocus = root.getAttribute("data-focus") === "true"
    focusBtn?.classList.toggle("is-active", isFocus)
  }
  syncFocusBtn()

  focusBtn?.addEventListener(
    "click",
    () => {
      const next = root.getAttribute("data-focus") === "true" ? "false" : "true"
      root.setAttribute("data-focus", next)
      localStorage.setItem("ting-focus", next)
      syncFocusBtn()
    },
    { signal },
  )

  // Prefs popover toggle
  const prefsToggle = document.getElementById("prefs-toggle-btn")
  const prefsPopover = document.getElementById("prefs-popover")

  prefsToggle?.addEventListener(
    "click",
    (e) => {
      e.stopPropagation()
      if (!prefsPopover) return
      const nextHidden = !prefsPopover.hidden
      prefsPopover.hidden = nextHidden
      prefsToggle.classList.toggle("is-active", !nextHidden)
    },
    { signal },
  )

  document.addEventListener(
    "click",
    (e) => {
      if (!prefsPopover || prefsPopover.hidden) return
      if (!prefsPopover.contains(e.target as Node) && e.target !== prefsToggle) {
        prefsPopover.hidden = true
        prefsToggle?.classList.remove("is-active")
      }
    },
    { signal },
  )

  // Segmented controls for font size & reading width
  const updateSelected = (group: string, value: string) => {
    document.querySelectorAll<HTMLButtonElement>(`[data-pref-group="${group}"]`).forEach((btn) => {
      btn.classList.toggle("is-selected", btn.dataset.prefValue === value)
    })
  }

  updateSelected("fontSize", root.getAttribute("data-font-size") || "md")
  updateSelected("width", root.getAttribute("data-width") || "normal")
  updateSelected("fontFamily", root.getAttribute("data-font-family") || "sans")
  updateSelected("lineHeight", root.getAttribute("data-line-height") || "standard")

  document.querySelectorAll<HTMLButtonElement>("[data-pref-group]").forEach((btn) => {
    btn.addEventListener(
      "click",
      () => {
        const group = btn.dataset.prefGroup
        const value = btn.dataset.prefValue
        if (!group || !value) return
        if (group === "fontSize") {
          root.setAttribute("data-font-size", value)
          localStorage.setItem("ting-font-size", value)
        } else if (group === "width") {
          root.setAttribute("data-width", value)
          localStorage.setItem("ting-width", value)
        } else if (group === "fontFamily") {
          root.setAttribute("data-font-family", value)
          localStorage.setItem("ting-font-family", value)
        } else if (group === "lineHeight") {
          root.setAttribute("data-line-height", value)
          localStorage.setItem("ting-line-height", value)
        }
        updateSelected(group, value)
      },
      { signal },
    )
  })

  // Mobile column sidebar drawer with backdrop, scroll lock and ESC close
  const mobileMenuBtn = document.getElementById("mobile-menu-btn")
  const drawerBackdrop = document.getElementById("mobile-drawer-backdrop")
  const syncDrawer = () => {
    const open = document.body.classList.contains("mobile-drawer-open")
    if (drawerBackdrop) drawerBackdrop.hidden = !open
    document.body.style.overflow = open ? "hidden" : ""
  }
  const closeDrawer = () => {
    document.body.classList.remove("mobile-drawer-open")
    syncDrawer()
  }
  mobileMenuBtn?.addEventListener(
    "click",
    () => {
      document.body.classList.toggle("mobile-drawer-open")
      syncDrawer()
    },
    { signal },
  )
  drawerBackdrop?.addEventListener("click", closeDrawer, { signal })
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape" && document.body.classList.contains("mobile-drawer-open")) closeDrawer()
    },
    { signal },
  )
  document.addEventListener(
    "click",
    (e) => {
      if (!document.body.classList.contains("mobile-drawer-open")) return
      const target = e.target as HTMLElement
      if (!target.closest(".column-sidebar") && !target.closest("#mobile-menu-btn")) {
        closeDrawer()
      }
    },
    { signal },
  )
  signal.addEventListener("abort", () => {
    if (document.body.classList.contains("mobile-drawer-open")) document.body.style.overflow = ""
  })
}

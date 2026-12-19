// Pass directly to Playwright page.evaluate(). Does not capture text, IDs or screenshots.
// Targets must be ordinary CSS boxes. Use the boundary sample on the actual border owner.
export function observeWeb({build, trace, selectors}) {
  const samples = []
  const hex = color => {
    const rgb = color.match(/^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/)
    return rgb ? '#' + rgb.slice(1).map(v => (+v).toString(16).padStart(2,'0')).join('') : null
  }
  function colors(el) {
    let bg
    for (let n = el; n; n = n.parentElement) {
      const s = getComputedStyle(n)
      if (s.opacity !== '1' || s.filter !== 'none' || s.mixBlendMode !== 'normal') return null
      if (bg !== undefined) continue
      if (s.backgroundImage !== 'none') return null
      if (s.backgroundColor !== 'rgba(0, 0, 0, 0)') bg = hex(s.backgroundColor)
    }
    return bg ?? null
  }
  for (const [kind, selector] of Object.entries(selectors)) {
    const nodes = document.querySelectorAll(selector)
    if (!nodes.length) samples.push({kind})
    for (const node of nodes) {
      const s = getComputedStyle(node)
      const rect = node.getBoundingClientRect()
      if (!rect.width || !rect.height || s.visibility !== 'visible') { samples.push({kind}); continue }
      if (kind === 'target') samples.push({kind, width:rect.width, height:rect.height})
      else if (kind === 'boundary') {
        const visible = parseFloat(s.borderTopWidth) > 0 && !['hidden','none'].includes(s.borderTopStyle)
        samples.push({kind, fg:visible ? hex(s.borderTopColor) : null, bg:colors(node.parentElement)})
      } else {
        samples.push({kind, fg:hex(s.color), bg:colors(node), px:parseFloat(s.fontSize),
          linePx:parseFloat(s.lineHeight) || null})
      }
    }
  }
  return {build,trace,samples}
}

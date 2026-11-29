// Pure logic for the workspace switcher: no QML, no Quickshell, so Node can test it.
// BarWidget.qml turns Hyprland's live objects into the plain shapes taken here.

const MAX_TEXT = 120
// Hyprland numbers workspaces in a block of ten per monitor (1-10, 11-20, ...), and
// the bar shows each by its place in its block. See omarchy.workspaces.
const SLOTS = 10

// Window titles and classes come from whatever app opened the window: treat them as
// untrusted. Collapse whitespace and bound the length before anything displays them.
function cleanText(value) {
  const text = String(value === undefined || value === null ? "" : value).replace(/\s+/g, " ").trim()
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT - 1) + "…" : text
}

// Hyprland addresses arrive as "0x55d1…" from IPC and as bare hex from Quickshell's
// events. Anything else is refused, so no other text ever reaches a dispatch.
function normalizeAddress(address) {
  const text = String(address || "").trim().toLowerCase()
  const hex = text.indexOf("0x") === 0 ? text.slice(2) : text
  return /^[0-9a-f]{1,16}$/.test(hex) ? "0x" + hex : ""
}

// Focusing a window by address also switches to its workspace (and monitor).
function focusExpression(address) {
  const normalized = normalizeAddress(address)
  return normalized ? 'hl.dsp.focus({ window = "address:' + normalized + '" })' : ""
}

function finite(value) {
  const n = Number(value)
  return isFinite(n) ? n : NaN
}

// The monitor's size in the logical coordinates window geometry uses: pixels over
// scale, with width and height swapped when it is rotated a quarter turn.
function logicalSize(monitor) {
  if (!monitor) return null
  const scale = finite(monitor.scale) > 0 ? finite(monitor.scale) : 1
  let w = finite(monitor.width) / scale
  let h = finite(monitor.height) / scale
  if (finite(monitor.transform) % 2 === 1) { const t = w; w = h; h = t }
  return w > 0 && h > 0 ? { x: finite(monitor.x) || 0, y: finite(monitor.y) || 0, w: w, h: h } : null
}

function clamp01(value) {
  return Math.max(0, Math.min(1, value))
}

// Each window's place on its monitor as fractions (0-1) of the monitor, so a tile of
// any size can draw it. Without usable geometry for every window, they share the tile
// side by side instead, which is how a fresh dwindle workspace looks anyway.
function layoutWindows(windows, monitor) {
  const screen = logicalSize(monitor)
  const placed = windows.map(function(win) {
    const at = win.at || [], size = win.size || []
    if (!screen || !(finite(size[0]) > 0) || !(finite(size[1]) > 0) || !isFinite(finite(at[0])) || !isFinite(finite(at[1]))) return null
    const left = (finite(at[0]) - screen.x) / screen.w
    const top = (finite(at[1]) - screen.y) / screen.h
    const x = clamp01(left), y = clamp01(top)
    return { x: x, y: y, w: clamp01(left + finite(size[0]) / screen.w) - x, h: clamp01(top + finite(size[1]) / screen.h) - y }
  })
  const usable = placed.every(function(rect) { return rect && rect.w > 0 && rect.h > 0 })
  return windows.map(function(win, i) {
    return usable ? placed[i] : { x: i / windows.length, y: 0, w: 1 / windows.length, h: 1 }
  })
}

// Whether a window may be captured right now. Starting a capture of a window that has
// no monitor crashes Hyprland 0.56.2: CScreenshareSession::init uses the window's
// monitor without checking it (it has none while the outputs are gone, around monitor
// sleep, wake and unplug, and transiently after they come back). So a capture starts
// only for a mapped window whose monitor, as Hyprland itself reports it, is one of the
// enabled monitors present now. Anything missing or unknown means no.
// monitorId: the window's `monitor` from Hyprland (-1 when it has none).
// monitors: [{ id, disabled, width, height }] from Hyprland's monitor list.
function canCapture(monitorId, mapped, monitors) {
  if (mapped !== true) return false
  if (monitorId === null || monitorId === undefined || monitorId === "") return false
  const id = Number(monitorId)
  if (!Number.isInteger(id) || id < 0) return false
  return (monitors || []).some(function(m) {
    return m && Number(m.id) === id && m.disabled !== true && finite(m.width) > 0 && finite(m.height) > 0
  })
}

// Hyprland 0.56.2 can also lose a window's monitor between the plugin's last look at it
// and the capture request reaching the compositor (an output going to sleep, say), and
// no client-side check can close that gap. Only 0.57.0 checks the monitor itself
// (hyprwm/Hyprland#16451), so captures need 0.57.0 or newer.
// versionJson: the output of `hyprctl version -j`. Anything unreadable means no.
const MIN_CAPTURE_VERSION = [0, 57, 0]

function capturesSupported(versionJson) {
  let info
  try { info = JSON.parse(String(versionJson === undefined || versionJson === null ? "" : versionJson)) } catch (e) { return false }
  if (!info || typeof info !== "object") return false
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(info.version || info.tag || ""))
  if (!match) return false
  for (let i = 0; i < 3; i++) {
    const part = Number(match[i + 1])
    if (part !== MIN_CAPTURE_VERSION[i]) return part > MIN_CAPTURE_VERSION[i]
  }
  return true
}

// A capture holds the window at full resolution however small it is drawn: its logical
// size times the monitor's scale, 4 bytes a pixel. A window of unknown size is costed as
// its whole monitor.
function captureBytes(size, monitor) {
  const scale = monitor && finite(monitor.scale) > 0 ? finite(monitor.scale) : 1
  const w = finite((size || [])[0]), h = finite((size || [])[1])
  if (w > 0 && h > 0) return Math.round(w * scale) * Math.round(h * scale) * 4
  const mw = monitor ? finite(monitor.width) : NaN, mh = monitor ? finite(monitor.height) : NaN
  return mw > 0 && mh > 0 ? mw * mh * 4 : Infinity
}

// All the captures of one overlay together stay within this, so a desktop full of
// large windows can't cost a burst of memory: about 16 full-screen 1080p windows, or 4
// at 4K. The rest show their icon.
const CAPTURE_BUDGET = 128 * 1024 * 1024

// Hands the budget out in order: windows on the workspaces on screen now, then the
// scratchpad while it is down, then the other workspaces by number. A window that
// doesn't fit is skipped, and smaller ones after it may still fit. Hidden special
// workspaces are never drawn, so never captured. Only ever turns `capturable` off.
// activeIds: the workspace ids on screen. budget: bytes (0 captures nothing).
function withCaptureBudget(workspaces, activeIds, budget) {
  const active = (activeIds || []).map(Number)
  const onScreen = function(ws) { return !ws.special && active.indexOf(ws.id) !== -1 }
  const order = workspaces.filter(onScreen)
    .concat(workspaces.filter(function(ws) { return ws.special && ws.shown }))
    .concat(workspaces.filter(function(ws) { return !ws.special && !onScreen(ws) }))
  let left = finite(budget) > 0 ? finite(budget) : 0
  const allowed = {}
  order.forEach(function(ws) {
    ws.windows.forEach(function(win) {
      if (win.capturable === true && win.captureBytes <= left) {
        allowed[win.address] = true
        left -= win.captureBytes
      }
    })
  })
  return workspaces.map(function(ws) {
    return Object.assign({}, ws, {
      windows: ws.windows.map(function(win) {
        return Object.assign({}, win, { capturable: allowed[win.address] === true })
      })
    })
  })
}

// Hyprland rejects a capture of a window while it is being resized (a new window
// tiling in beside it, say), and Quickshell then drops that capture for good. So one
// that hasn't arrived CAPTURE_RETRY_MS after it was asked for is asked for again, at
// most CAPTURE_RETRIES times; then the window shows its icon. This is not polling: the
// timer only runs after a capture was asked for and hasn't arrived.
const CAPTURE_RETRIES = 5
const CAPTURE_RETRY_MS = 300

function retryCapture(allowed, hasContent, attempts) {
  return allowed === true && hasContent !== true && attempts < CAPTURE_RETRIES
}

// workspaces: [{ id, name, monitor: { name, x, y, width, height, scale, transform },
//   shown, windows: [{ address, appId, title, at: [x, y], size: [w, h], floating, icon, ref,
//   monitorId, mapped }] }]
// monitors: Hyprland's monitor list, for canCapture.
// `shown` says whether a special workspace is on screen right now (Hyprland hides the
// scratchpad until its hotkey brings it down). `ref` is passed through untouched (the
// live toplevel, for its thumbnail). Each window gets `capturable` from canCapture and
// `captureBytes`, what its capture would cost.
// Returns the occupied ones only, by number; special (scratchpad) workspaces, whose
// ids are negative, come after them by name. Floating windows are drawn last, on top.
function occupiedWorkspaces(workspaces, monitors) {
  const list = (workspaces || [])
    .map(function(ws) {
      const monitor = ws.monitor || null
      const windows = (ws.windows || [])
        .map(function(win) {
          return {
            address: normalizeAddress(win.address),
            appId: cleanText(win.appId),
            title: cleanText(win.title),
            floating: win.floating === true,
            // Whether it lives on a special (scratchpad) workspace.
            special: Number(ws.id) < 0,
            icon: String(win.icon || ""),
            at: win.at,
            size: win.size,
            capturable: canCapture(win.monitorId, win.mapped, monitors),
            captureBytes: captureBytes(win.size, monitor),
            ref: win.ref
          }
        })
        .filter(function(win) { return win.address !== "" })
      windows.sort(function(a, b) { return (a.floating ? 1 : 0) - (b.floating ? 1 : 0) })
      const rects = layoutWindows(windows, monitor)
      windows.forEach(function(win, i) {
        win.rect = rects[i]
        delete win.at
        delete win.size
      })
      const screen = logicalSize(monitor)
      return {
        id: Number(ws.id),
        name: cleanText(ws.name),
        special: Number(ws.id) < 0,
        shown: Number(ws.id) < 0 && ws.shown === true,
        monitorName: cleanText(monitor && monitor.name),
        aspect: screen ? screen.w / screen.h : 16 / 9,
        windows: windows
      }
    })
    .filter(function(ws) { return ws.windows.length > 0 })

  list.sort(function(a, b) {
    if (a.special !== b.special) return a.special ? 1 : -1
    if (a.special) return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    return a.id - b.id
  })
  return list
}

// A workspace cropped to just its windows: rects re-measured inside their bounding box,
// `aspect` the box's own shape, and `extent` the box as a fraction of the monitor.
// Used for the scratchpad, drawn as its windows at their size with no screen behind.
function windowBounds(ws) {
  const wins = ws.windows || []
  if (wins.length === 0) return Object.assign({}, ws, { extent: { w: 1, h: 1 } })
  const left = Math.min.apply(null, wins.map(function(w) { return w.rect.x }))
  const top = Math.min.apply(null, wins.map(function(w) { return w.rect.y }))
  const right = Math.max.apply(null, wins.map(function(w) { return w.rect.x + w.rect.w }))
  const bottom = Math.max.apply(null, wins.map(function(w) { return w.rect.y + w.rect.h }))
  const bw = Math.max(1e-6, right - left), bh = Math.max(1e-6, bottom - top)
  return Object.assign({}, ws, {
    aspect: (ws.aspect > 0 ? ws.aspect : 16 / 9) * bw / bh,
    extent: { w: bw, h: bh },
    windows: wins.map(function(w) {
      return Object.assign({}, w, { rect: { x: (w.rect.x - left) / bw, y: (w.rect.y - top) / bh, w: w.rect.w / bw, h: w.rect.h / bh } })
    })
  })
}

function regular(workspaces) {
  return workspaces.filter(function(ws) { return !ws.special })
}

// Only the special workspaces on screen: the popup shows the scratchpad while it is down.
function shownSpecial(workspaces) {
  return workspaces.filter(function(ws) { return ws.special && ws.shown })
}

// Labels match the bar: each monitor numbers its own block 1-9, then 0. The monitor's
// name is added only when the occupied workspaces sit on more than one monitor.
function slotLabel(id) {
  const slot = (id - 1) % SLOTS + 1
  return slot === SLOTS ? "0" : String(slot)
}

function spansMonitors(workspaces) {
  const names = {}
  workspaces.forEach(function(ws) { if (ws.monitorName) names[ws.monitorName] = true })
  return Object.keys(names).length > 1
}

function workspaceLabel(ws, withMonitor) {
  let label
  if (ws.special) label = ws.name.replace(/^special:/, "") || "special"
  else if (ws.id > 0) label = slotLabel(ws.id)
  else label = ws.name || String(ws.id)
  return withMonitor && ws.monitorName ? label + " · " + ws.monitorName : label
}

// A window's name for tooltips and the cursor: the app, falling back to the title.
function windowLabel(win) {
  return win.appId || win.title || "?"
}

function windowCount(workspaces) {
  return workspaces.reduce(function(n, ws) { return n + ws.windows.length }, 0)
}

// Every window in display order, for keyboard navigation over one flat list.
function flatWindows(workspaces) {
  const out = []
  workspaces.forEach(function(ws) { ws.windows.forEach(function(win) { out.push(win) }) })
  return out
}

function moveCursor(index, delta, count) {
  if (count <= 0) return -1
  if (index < 0) return delta > 0 ? 0 : count - 1
  return Math.max(0, Math.min(count - 1, index + delta))
}

// Tile size and columns for `count` workspaces in the space given, Mission Control
// style: spread out in as few rows as possible. The fewest rows whose tiles are still
// at least minTile wide win; if no layout reaches minTile, the one with the biggest
// tiles does. Each tile is a caption line plus a screen of the monitor's shape, never
// wider than maxTile and never taller in total than the space.
function fitTiles(count, width, height, spacing, aspect, captionHeight, maxTile, minTile) {
  const shape = aspect > 0 ? aspect : 16 / 9
  if (!(count > 0) || !(width > 0)) return { columns: 1, tileWidth: Math.max(0, Math.floor(Math.min(width || 0, maxTile))) }
  let biggest = { columns: 1, tileWidth: -1 }
  for (let c = count; c >= 1; c--) {
    const rows = Math.ceil(count / c)
    const byWidth = (width - (c - 1) * spacing) / c
    const byHeight = height > 0 ? ((height - (rows - 1) * spacing) / rows - captionHeight) * shape : Infinity
    const w = Math.max(0, Math.floor(Math.min(byWidth, byHeight, maxTile)))
    if (minTile > 0 && w >= minTile) return { columns: c, tileWidth: w }
    if (w > biggest.tileWidth) biggest = { columns: c, tileWidth: w }
  }
  return biggest
}

// The steps that turn a list model's keys `from` into `to`, touching only what
// changed: keys that are gone are removed, keys already there are moved into place,
// and new keys are inserted. The view keeps the delegate of every key that stays, so a
// thumbnail (a capture) survives updates instead of restarting. Steps apply in order:
// { op: "remove", at }, { op: "move", from, to }, { op: "insert", at, key }.
function keyedChanges(from, to) {
  const steps = []
  const list = (from || []).slice()
  const target = to || []
  for (let i = list.length - 1; i >= 0; i--) {
    if (target.indexOf(list[i]) === -1) {
      steps.push({ op: "remove", at: i })
      list.splice(i, 1)
    }
  }
  target.forEach(function(key, i) {
    if (list[i] === key) return
    const at = list.indexOf(key)
    if (at === -1) {
      steps.push({ op: "insert", at: i, key: key })
      list.splice(i, 0, key)
    } else {
      steps.push({ op: "move", from: at, to: i })
      list.splice(i, 0, list.splice(at, 1)[0])
    }
  })
  return steps
}

// Split a list into rows of `size`, so each row can be centered on its own.
function chunk(list, size) {
  const rows = []
  for (let i = 0; i < list.length; i += Math.max(1, size)) rows.push(list.slice(i, i + Math.max(1, size)))
  return rows
}

if (typeof module !== "undefined") {
  module.exports = {
    MAX_TEXT, SLOTS, cleanText, normalizeAddress, focusExpression, logicalSize, layoutWindows, canCapture,
    capturesSupported, captureBytes, CAPTURE_BUDGET, withCaptureBudget,
    CAPTURE_RETRIES, CAPTURE_RETRY_MS, retryCapture,
    occupiedWorkspaces, windowBounds, regular, shownSpecial, slotLabel, spansMonitors, workspaceLabel,
    windowLabel, windowCount, flatWindows, moveCursor, fitTiles, chunk, keyedChanges
  }
}

import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { readFileSync } from "node:fs"
import type { Stats, DiskInfo, NetInfo } from "./rpc.js"

/**
 * Host-side data collection for the system-stats plugin.
 *
 * Every collector is defensive: on any failure it returns a safe fallback so the
 * panel keeps rendering. CPU temperature is layered across platforms:
 * LibreHardwareMonitor over HTTP on this WSL2 host (thermal zones are absent in
 * WSL), `systeminformation` on bare Linux/macOS/Windows (null on WSL2), then
 * sysfs thermal zones on bare Linux — either degrades to null. Other
 * collectors degrade per-field.
 */

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const execFileAsync = promisify(execFile)

// TTL cache for the Windows host RAM read (see readRamWindows) — the refresh
// loop may tick as fast as every 200ms, which would spawn powershell.exe constantly.
const RAM_WINDOWS_CACHE_MS = 5000
let ramWindowsCache: { at: number; value: RamInfo } | null = null

/**
 * Run a command and resolve its stdout. Async (promisified `execFile`) so the
 * event loop is never blocked by a synchronous spawn — the GPU read must not
 * stall the RPC server's tick loop.
 */
async function run(
  cmd: string,
  args: string[],
  signal: AbortSignal | undefined,
  timeoutMs = 5000,
): Promise<string> {
  const { stdout } = await execFileAsync(cmd, args, {
    timeout: timeoutMs,
    signal,
  })
  return stdout
}

function parseMiB(raw: string): number {
  const m = raw.trim().match(/([\d.]+)/)
  return m ? Math.round(parseFloat(m[1])) : 0
}

interface GpuInfo {
  name: string | null
  usedMiB: number
  totalMiB: number
  tempC: number | null
  utilPct: number
}

interface RamInfo {
  totalBytes: number
  usedBytes: number
  freeBytes: number
}

interface CpuInfo {
  loadPct: number
  tempC: number | null
}

/**
 * nvidia-smi (verified working on this WSL wrapper):
 *   --query-gpu=name,memory.used,memory.total,temperature.gpu,utilization.gpu
 *   --format=csv
 * Plain CSV (no noheader/nounit modifiers — those are rejected). Split on ",".
 */
async function readGpu(signal?: AbortSignal): Promise<GpuInfo> {
  const empty: GpuInfo = { name: null, usedMiB: 0, totalMiB: 0, tempC: null, utilPct: 0 }
  try {
    const out = await run(
      "nvidia-smi",
      [
        "--query-gpu=name,memory.used,memory.total,temperature.gpu,utilization.gpu",
        "--format=csv",
      ],
      signal,
    )
    const lines = out.trim().split("\n")
    if (lines.length < 2) return empty
    const parts = lines[1].split(",").map((s) => s.trim())
    if (parts.length < 5) return empty
    return {
      name: parts[0] || null,
      usedMiB: parseMiB(parts[1]),
      totalMiB: parseMiB(parts[2]),
      tempC: parts[3] ? parseInt(parts[3], 10) : null,
      utilPct: parseInt(parts[4], 10) || 0,
    }
  } catch {
    return empty
  }
}

// --- RAM: WSL2 -> Windows host totals, else /proc/meminfo ------------------------

/**
 * True when running inside a WSL distro. Signals: the kernel release string
 * (e.g. `6.18.58.1-microsoft-standard-WSL2`) and the WSL_DISTRO_NAME env var.
 */
function isWsl(): boolean {
  try {
    const version = readFileSync("/proc/version", "utf8")
    if (/microsoft-standard-WSL/i.test(version)) return true
  } catch {
    // unreadable /proc/version -> fall through to the env-var check
  }
  return Boolean(process.env.WSL_DISTRO_NAME?.trim() || process.env.WSL_INTEROP?.trim())
}

/**
 * Windows host RAM via the WSL2 interop (powershell.exe -> CIM over WMI). Values
 * come back in kB: TotalVisibleMemorySize = total physical memory, FreePhysicalMemory
 * = free physical memory; used = total - free, so used + free === total. Returns
 * zeros when the Windows side is unreachable (interop disabled, CIM error, timeout)
 * so the caller can fall back to /proc/meminfo.
 */
async function readRamWindows(signal?: AbortSignal): Promise<RamInfo> {
  const empty: RamInfo = { totalBytes: 0, usedBytes: 0, freeBytes: 0 }
  // The refresh loop can tick as fast as every 200ms (settings presets); spawning
  // powershell.exe each time would thrash the process table, so cache the host
  // numbers for a few seconds (RAM usage is displayed at ~1s granularity anyway).
  const cached = ramWindowsCache
  if (cached && Date.now() - cached.at < RAM_WINDOWS_CACHE_MS) return cached.value
  try {
    const script =
      "$o = Get-CimInstance -ClassName Win32_OperatingSystem; " +
      "$t = [double]$o.TotalVisibleMemorySize; $f = [double]$o.FreePhysicalMemory; " +
      "Write-Output ($t.ToString() + ' ' + $f.ToString())"
    const out = await run("powershell.exe", ["-NoProfile", "-Command", script], signal, 15000)
    const parts = out.trim().split(" ").map((s) => parseFloat(s))
    const totalK = parts[0]
    const freeK = parts[1]
    if (!Number.isFinite(totalK) || !Number.isFinite(freeK) || totalK <= 0) return empty
    const usedK = Math.max(0, totalK - freeK)
    const value: RamInfo = { totalBytes: totalK * 1024, usedBytes: usedK * 1024, freeBytes: freeK * 1024 }
    ramWindowsCache = { at: Date.now(), value }
    return value
  } catch {
    return empty
  }
}

/**
 * /proc/meminfo (values in kB -> *1024).
 *
 * `freeBytes` is MemAvailable, not MemFree: on Linux MemFree excludes reclaimable
 * page cache, so it is tiny (a few hundred MB) on a healthy machine and does not
 * add up with `used = MemTotal - MemAvailable`. Reporting MemFree made the panel
 * show e.g. "20.42 / 25.44 GB" used with only "0.24 GB" free. MemAvailable is what
 * the user can actually allocate, and `usedBytes + freeBytes === totalBytes`.
 * Fall back to MemFree on kernels without MemAvailable (< 3.14).
 */
async function readRam(signal?: AbortSignal): Promise<RamInfo> {
  const empty: RamInfo = { totalBytes: 0, usedBytes: 0, freeBytes: 0 }
  if (isWsl()) {
    // WSL2: report the Windows host memory (what Task Manager shows) instead of
    // the Linux VM's allocated memory; fall back to /proc/meminfo when the
    // Windows query fails (interop disabled, CIM unreachable, timeout, ...).
    const fromWindows = await readRamWindows(signal)
    if (fromWindows.totalBytes > 0) return fromWindows
  }
  try {
    const text = readFileSync("/proc/meminfo", "utf8")
    const get = (key: string): number => {
      const m = text.match(new RegExp(`^${key}:\\s+(\\d+)`, "m"))
      return m ? parseInt(m[1], 10) : 0
    }
    const total = get("MemTotal")
    const available = get("MemAvailable") || get("MemFree")
    const used = Math.max(0, total - available)
    return { totalBytes: total * 1024, usedBytes: used * 1024, freeBytes: available * 1024 }
  } catch {
    return empty
  }
}

interface StatSample {
  total: number
  idle: number
}

function readStat(): StatSample {
  const line = readFileSync("/proc/stat", "utf8")
    .split("\n")
    .find((l) => l.startsWith("cpu "))
  if (!line) return { total: 0, idle: 0 }
  const nums = line.split(/\s+/).slice(1).map(Number)
  const total = nums.reduce((a, b) => a + b, 0)
  const idle = (nums[3] || 0) + (nums[4] || 0) // idle + iowait
  return { total, idle }
}

/** Sample /proc/stat twice (~150ms gap): load% = (Δtotal − Δidle) / Δtotal × 100 */
async function readCpuLoad(signal?: AbortSignal): Promise<number> {
  try {
    const a = readStat()
    await sleep(150)
    if (signal?.aborted) return 0
    const b = readStat()
    const dTotal = b.total - a.total
    const dIdle = b.idle - a.idle
    if (dTotal <= 0) return 0
    return Math.max(0, Math.min(100, ((dTotal - dIdle) / dTotal) * 100))
  } catch {
    return 0
  }
}

// --- CPU temperature: layered across platforms -------------------------------
//
// The active host is WSL2, where /sys/class/thermal has no thermal_zone* nodes,
// so the bare-Linux path (readCpuTempSysfs) resolves to null. In WSL2 sensor
// data lives on the Windows side, so the first method talks to LibreHardware-
// Monitor's remote web server over HTTP and reads the package/core temp back.
// On a bare Linux box the sysfs path is used instead.

interface LhmNode {
  Text: string
  Value?: string
  Children?: LhmNode[]
}

interface LhmSensor {
  path: string
  celsius: number
}

// Hosts to probe, in order. `SYSTEM_STATS_LHM_HOST` forces a single host (e.g.
// the Windows LAN IP when WSL runs in NAT mode and Windows sits on another
// subnet). Otherwise try loopback (mirrored networking on Win11 22H2+) and the
// WSL default gateway (NAT mode) — on this host the gateway (172.25.192.1)
// answers :8085, reaching LHM on Windows.
async function lhmHosts(): Promise<string[]> {
  const explicit = process.env.SYSTEM_STATS_LHM_HOST?.trim()
  if (explicit) return [explicit]
  const hosts = ["localhost"]
  try {
    const out = await run("ip", ["route", "show", "default"], undefined)
    const gw = out.match(/default via (\S+)/)?.[1]
    if (gw) hosts.push(gw)
  } catch {
    // no routing table / `ip` missing -> loopback only
  }
  return hosts
}

async function fetchLhm(signal?: AbortSignal): Promise<LhmNode | null> {
  for (const host of await lhmHosts()) {
    const url = `http://${host}:8085/data.json`
    try {
      // A short per-host timeout so a down/unreachable LHM never stalls the
      // refresh loop; any failure falls through to the next candidate.
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) })
      if (res.ok) return (await res.json()) as LhmNode
    } catch {
      // try next candidate
    }
  }
  return null
}

// Walk the LHM tree collecting every node whose value is a temperature. Russian
// locale arrives as "79,0 °C", so parse the first number after normalising the
// decimal comma.
function collectLhmSensors(
  node: LhmNode,
  path: string[] = [],
  out: LhmSensor[] = [],
): LhmSensor[] {
  const p = [...path, node.Text]
  const value = node.Value
  if (value && /°C/i.test(value)) {
    const m = value.replace(",", ".").match(/(-?\d+(?:\.\d+))/)
    if (m) out.push({ path: p.join(" / "), celsius: parseFloat(m[1]) })
  }
  ;(node.Children || []).forEach((c) => collectLhmSensors(c, p, out))
  return out
}

// Prefer the aggregate CPU temperature (Intel "CPU Package", AMD "Tctl/Tdie")
// over per-core readings and over "Distance to TjMax".
function pickCpuTemp(sensors: LhmSensor[]): number | null {
  const ranked = sensors
    .filter((s) => /CPU Package|Tctl|Tdie/i.test(s.path))
    .sort((a, b) => cpuRank(a.path) - cpuRank(b.path))
  return ranked.length ? ranked[0].celsius : null
}
function cpuRank(path: string): number {
  if (/CPU Package|Tctl|Tdie/i.test(path)) return 0
  if (/Core Average/i.test(path)) return 1
  return 2
}

// Method 1: LHM over HTTP (WSL2 / Windows sensor host). async because of fetch.
async function readCpuTempLhm(signal?: AbortSignal): Promise<number | null> {
  const tree = await fetchLhm(signal)
  if (!tree) return null
  return pickCpuTemp(collectLhmSensors(tree))
}

// Method 2: systeminformation (cross-platform, non-WSL). Dynamic import so a
// missing/unloadable package degrades to null instead of crashing the RPC
// process. On WSL2 it returns null (the VM has no host sensors), so it falls
// through to sysfs. Numbers, not localized strings.
async function readCpuTempSi(signal?: AbortSignal): Promise<number | null> {
  try {
    if (signal?.aborted) return null
    const mod = await import("systeminformation")
    const si = mod.systeminformation ?? mod.default ?? mod
    const t = await si.cpuTemperature()
    const v =
      typeof t?.main === "number"
        ? t.main
        : typeof t?.max === "number"
          ? t.max
          : null
    if (v != null && v > 0 && !Number.isNaN(v)) return v
  } catch {
    // package missing / platform unsupported / no sensors
  }
  return null
}

// Method 3: bare-Linux thermal zones. Returns null when no cpu/core zone exists
// (as on this WSL2 host). Temps are stored in milli-Celsius.
function readCpuTempSysfs(): number | null {
  try {
    for (let i = 0; i < 5; i++) {
      const typePath = `/sys/class/thermal/thermal_zone${i}/type`
      const tempPath = `/sys/class/thermal/thermal_zone${i}/temp`
      let type = ""
      try {
        type = readFileSync(typePath, "utf8").trim().toLowerCase()
      } catch {
        continue
      }
      if (type.includes("cpu") || type.includes("core") || type.includes("x86_pkg")) {
        const raw = readFileSync(tempPath, "utf8").trim()
        const c = parseInt(raw, 10)
        if (!Number.isNaN(c) && c > 0) return c / 1000
      }
    }
    return null
  } catch {
    return null
  }
}

// Layered CPU temperature. Order matters: LHM first (this WSL2 host), then
// systeminformation (bare Linux/macOS/Windows — null on WSL2), then sysfs
// (bare Linux). Any method returning null is skipped by collectStats.
async function readCpuTemp(signal?: AbortSignal): Promise<number | null> {
  const fromLhm = await readCpuTempLhm(signal)
  if (fromLhm != null) return fromLhm
  const fromSi = await readCpuTempSi(signal)
  if (fromSi != null) return fromSi
  return readCpuTempSysfs()
}


// --- Disks: df -P -B1 (POSIX, one block per byte) ----------------------------
//
// Pseudo filesystems (tmpfs, devtmpfs, overlay, rootfs, WSL-internal "none",
// drivers, etc.) are filtered out so the panel shows only real mounts.
const PSEUDO_FS = /^(none|rootfs|drivers|tmpfs|devtmpfs|overlay|squashfs|efivarfs|cgroup|cgroup2|proc|sysfs|devpts|mqueue|shm|pstore|debugfs|tracefs|configfs|fusectl|binfmt_misc|rpc_pipefs|autofs|nsfs|bpf|hugetlbfs|securityfs|selinuxfs|ramfs|fuse|wsl|wslg|init)$/i

async function readDisks(signal?: AbortSignal): Promise<DiskInfo[]> {
  try {
    const out = await run("df", ["-P", "-B1"], signal)
    const lines = out.trim().split("\n").slice(1)
    const disks: DiskInfo[] = []
    for (const line of lines) {
      const parts = line.trim().split(/\s+/)
      if (parts.length < 6) continue
      const [fs, total, used, avail, pct, ...mountParts] = parts
      const mount = mountParts.join(" ")
      if (!mount || PSEUDO_FS.test(fs)) continue
      const totalBytes = parseInt(total, 10) || 0
      const usedBytes = parseInt(used, 10) || 0
      const freeBytes = parseInt(avail, 10) || 0
      const usedPct = parseInt(pct, 10) || 0
      if (totalBytes <= 0) continue
      // Skip tiny WSL-internal mounts (e.g. /usr/src/linux-headers-*) — they
      // are not real user-facing storage and only add noise to the panel.
      if (totalBytes < 1024 ** 3) continue
      disks.push({ mount, totalBytes, usedBytes, freeBytes, usedPct })
    }
    return disks
  } catch {
    return []
  }
}

// --- Network: /proc/net/dev, sampled twice -----------------------------------
//
// Sums rx/tx bytes across every non-loopback interface. Two samples ~150ms
// apart give bytes/sec. Loopback is excluded (it is not real traffic).
function readNetBytes(): { rx: number; tx: number } {
  try {
    const text = readFileSync("/proc/net/dev", "utf8")
    let rx = 0
    let tx = 0
    for (const line of text.split("\n").slice(2)) {
      const m = line.match(/^\s*(\S+):\s*(.*)$/)
      if (!m) continue
      const iface = m[1].replace(/:$/, "")
      if (iface === "lo") continue
      const fields = m[2].trim().split(/\s+/)
      if (fields.length < 9) continue
      rx += parseInt(fields[0], 10) || 0
      tx += parseInt(fields[8], 10) || 0
    }
    return { rx, tx }
  } catch {
    return { rx: 0, tx: 0 }
  }
}

async function readNet(signal?: AbortSignal): Promise<NetInfo> {
  try {
    const a = readNetBytes()
    await sleep(150)
    if (signal?.aborted) return { rxBps: 0, txBps: 0 }
    const b = readNetBytes()
    const dt = 0.15
    return {
      rxBps: Math.max(0, Math.round((b.rx - a.rx) / dt)),
      txBps: Math.max(0, Math.round((b.tx - a.tx) / dt)),
    }
  } catch {
    return { rxBps: 0, txBps: 0 }
  }
}

export async function collectStats(signal?: AbortSignal): Promise<Stats> {
  const gpu = await readGpu(signal)
  const ram = await readRam(signal)
  const disks = await readDisks(signal)
  const temp = await readCpuTemp(signal)
  const load = await readCpuLoad(signal)
  const net = await readNet(signal)
  return {
    ram,
    cpu: { loadPct: Math.round(load * 10) / 10, tempC: temp },
    gpu,
    disks,
    net,
    collectedAt: Date.now(),
  }
}

/** Format bytes as human-readable GB. */
export function formatGB(bytes: number): string {
  if (!bytes) return "—"
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

/** Format bytes/sec as human-readable rate (e.g. "1.2 MB/s"). */
export function formatBps(bytesPerSec: number): string {
  if (!bytesPerSec) return "—"
  if (bytesPerSec < 1024) return `${bytesPerSec} B/s`
  if (bytesPerSec < 1024 ** 2) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`
  if (bytesPerSec < 1024 ** 3) return `${(bytesPerSec / 1024 ** 2).toFixed(1)} MB/s`
  return `${(bytesPerSec / 1024 ** 3).toFixed(2)} GB/s`
}

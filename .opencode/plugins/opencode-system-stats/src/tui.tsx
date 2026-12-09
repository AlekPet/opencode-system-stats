import {
  For,
  Show,
  createSignal,
  createEffect,
  createMemo,
  createContext,
  useContext,
  onCleanup,
} from "solid-js";
import { useTerminalDimensions } from "@opentui/solid";
import { TextAttributes } from "@opentui/core";
import { Plugin, usePlugin } from "@opencode/plugin/tui";
import { Stats } from "./rpc.js";
import type { Stats as StatsSnapshot, CustomTheme } from "./rpc.js";
import { formatGB, formatBps } from "./stats.js";

const PRESETS = [
  { value: 200, label: "200 ms" },
  { value: 500, label: "500 ms" },
  { value: 1000, label: "1000 ms" },
  { value: 2000, label: "2000 ms" },
  { value: 5000, label: "5000 ms" },
];

// Clamp an integer to an inclusive range. Used for the panel's free offsets
// (cells from the top-left corner) so a stored value can't place the panel
// off-screen or negative.
function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

// Retro 70s–90s early-computer phosphor palettes. Each theme is self-contained
// (no dependency on the host OS theme) so the "live terminal" look holds on
// dark or light hosts alike.
type ThemeName = "amber" | "green" | "mono";

interface Palette {
  bg: string;
  accent: string;
  base: string;
  muted: string;
  warn: string;
  crit: string;
  border: string;
}

// One entry in the merged theme map.
interface ThemeEntry {
  label: string;
  p: Palette;
}

// Built-in phosphor palettes. User themes are merged into the mutable `THEMES`
// below at setup(), so built-ins and custom share one code path (palette(),
// applyTheme(), the SettingsBody chips all read `THEMES`/`themeNames()`).
const BUILTIN_THEMES: Record<ThemeName, ThemeEntry> = {
  amber: {
    label: "Amber CRT",
    p: {
      bg: "#1a1200",
      accent: "#ffb000",
      base: "#ffcc66",
      muted: "#b37a00",
      warn: "#ff9500",
      crit: "#ff5530",
      border: "#ffb000",
    },
  },
  green: {
    label: "Green Phosphor",
    p: {
      bg: "#001800",
      accent: "#33ff66",
      base: "#88ffaa",
      muted: "#1f9944",
      warn: "#aaff22",
      crit: "#ff3355",
      border: "#33ff66",
    },
  },
  mono: {
    label: "Mono IBM",
    p: {
      bg: "#0a0a0a",
      accent: "#ffffff",
      base: "#eeeeee",
      muted: "#8a8a8a",
      warn: "#ffff55",
      crit: "#ff5555",
      border: "#cccccc",
    },
  },
};

// Merged theme map: built-ins plus any user themes from SYSTEM_STATS_THEME_DIR.
// Seeded with the built-ins so the selector always has options even when no
// custom themes load (missing dir, RPC failure, empty list). Mutable at setup()
// — the custom set is only known then — but read lazily at interaction time, so
// the selector and chips see the final contents.
const THEMES: Record<string, ThemeEntry> = { ...BUILTIN_THEMES };

// Names of every available theme (built-ins + custom). Built-ins are a
// constant; custom names are tracked in a Solid signal inside setup() so the
// settings chips re-render once the async RPC load completes.

// Panel density presets. A terminal gives every glyph a fixed cell size, so a
// plugin cannot shrink the text itself — "density" shrinks/grows the window
// around it instead: horizontal+vertical padding and the blank space between
// sections. Compact makes the whole panel smaller in BOTH dimensions while
// keeping every text row intact (no clipping); spacious gives it breathing
// room. The text size stays whatever the terminal font is.
type Density = "compact" | "normal" | "spacious";

const DENSITY_OPTIONS: { value: Density; label: string }[] = [
  { value: "compact", label: "Compact" },
  { value: "normal", label: "Normal" },
  { value: "spacious", label: "Spacious" },
];

// Per-density spacing. `padding` applies on all four sides of the panel and
// `sectionGap` is the vertical margin above/below each stat section and the
// footer, so both the width and height follow the chosen density.
const PADDING_BY_DENSITY: Record<Density, number> = {
  compact: 0,
  normal: 1,
  spacious: 2,
};
const GAP_BY_DENSITY: Record<Density, number> = {
  compact: 0,
  normal: 1,
  spacious: 2,
};

// The six anchor presets offered as quick one-click placements. The actual
// position is two free offsets (`posLeft`/`posTop` in cells from the top-left
// corner); these presets just set both offsets at once to a corner.
type Corner =
  | "top-left"
  | "top-center"
  | "top-right"
  | "bottom-left"
  | "bottom-center"
  | "bottom-right";

const CORNER_LABELS: Record<Corner, string> = {
  "top-left": "Top left",
  "top-center": "Top center",
  "top-right": "Top right",
  "bottom-left": "Bottom left",
  "bottom-center": "Bottom center",
  "bottom-right": "Bottom right",
};
const CORNERS = Object.keys(CORNER_LABELS) as Corner[];
const CORNER_OPTIONS = CORNERS.map((name) => ({
  title: CORNER_LABELS[name],
  value: name,
}));

// Absolute props that pin the overlay wrapper at a free cell offset from the
// terminal's top-left corner. `posLeft`/`posTop` are the user-set offsets in
// cells; `cols`/`rows` are the panel's footprint so we can clamp it on-screen.
// The wrapper is positioned directly with a single `top` and a single `left`,
// so it occupies ONLY the panel's own bounding box (a full-width wrapper used
// to span the whole terminal and intercept clicks behind it — the "blocks
// interaction" bug). `bottom`/`right` are always returned too: @opentui/solid's
// `spread` only iterates the keys of the NEXT props object and never deletes
// disappeared keys, so a partial object would leave stale edges and pin the
// panel in the wrong place. Keys set to `undefined` are cleared by the setters.
function overlayProps(
  posLeft: number,
  posTop: number,
  cols: number,
  rows: number,
  terminalCols: number,
  terminalRows: number
) {
  const inset = 1;
  // Clamp so the panel never scrolls off-screen, even for a stored offset that
  // predates the current terminal size or a wider-than-panel value.
  const clampedLeft = clampInt(posLeft, 0, Math.max(0, terminalCols - cols));
  const clampedTop = clampInt(posTop, 0, Math.max(0, terminalRows - rows));
  return {
    position: "absolute" as const,
    zIndex: 2600,
    top: clampedTop,
    bottom: undefined,
    left: clampedLeft,
    right: undefined,
  };
}

// Options shared by the `/system-stats-refresh` command and by clicking the
// panel footer. Kept as a plain list so both call sites stay in sync.
const REFRESH_OPTIONS = PRESETS.map((p) => ({
  title: p.label,
  value: `${p.value}ms`,
}));

// Open the floating refresh-rate selector and apply the chosen interval.
// Shared by the palette command and the panel footer's `onClick`.
function applyRefreshRate(
  context: ReturnType<typeof usePlugin>,
  refreshMs: () => number,
  setRefreshMs: (ms: number) => void
) {
  return context.ui.dialog
    .select({
      title: "Stats refresh rate",
      current: `${refreshMs()}ms`,
      options: REFRESH_OPTIONS,
    })
    .then((chosen) => {
      if (chosen) {
        const ms = Number.parseInt(chosen.replace(/ms$/, ""), 10);
        if (!Number.isNaN(ms) && ms > 0) setRefreshMs(ms);
      }
    });
}

// Open the theme selector dialog and persist the chosen palette.
// Shared by the palette command and the panel footer's theme switch.
function applyTheme(
  context: ReturnType<typeof usePlugin>,
  themeName: () => string,
  setTheme: (name: string) => void,
  themeNames: () => string[]
) {
  return context.ui.dialog
    .select({
      title: "System stats theme",
      // `current` must match an option `value` (not its title) to highlight.
      current: themeName(),
      options: themeNames().map((name) => ({
        title: THEMES[name]?.label ?? name,
        value: name,
      })),
    })
    .then((chosen) => {
      if (chosen) {
        const next = chosen as string;
        if (THEMES[next]) setTheme(next);
      }
    });
}

// Open the position selector and persist the chosen anchor via a corner preset.
// Needs the terminal size and the panel's footprint to resolve the opposite
// edge for right/bottom anchors, so it takes them as arguments. Returns the
// new posLeft/posTop so callers can persist them.
function cornerOffsets(
  corner: Corner,
  cols: number,
  rows: number,
  terminalCols: number,
  terminalRows: number
): { posLeft: number; posTop: number } {
  const inset = 1;
  switch (corner) {
    case "top-left":
      return { posLeft: inset, posTop: inset };
    case "top-right":
      return { posLeft: terminalCols - cols - inset, posTop: inset };
    case "top-center":
      return {
        posLeft: Math.max(inset, Math.floor((terminalCols - cols) / 2)),
        posTop: inset,
      };
    case "bottom-left":
      return { posLeft: inset, posTop: terminalRows - rows - inset };
    case "bottom-center":
      return {
        posLeft: Math.max(inset, Math.floor((terminalCols - cols) / 2)),
        posTop: terminalRows - rows - inset,
      };
    default:
      return { posLeft: terminalCols - cols - inset, posTop: terminalRows - rows - inset };
  }
}

function fmtTemp(c: number | null): string {
  return c == null ? "—" : `${Math.round(c)}°C`;
}

// A single labeled stat row: label (muted) | value (right aligned).
// Colors come from the active phosphor `palette` (provided by the parent
// `Panel` via context), so the retro look is identical on dark and light hosts.
function StatRow(props: { label: string; value: string; accent?: string }) {
  const palette = useContext(paletteCtx);
  return (
    <box flexDirection="row" alignItems="center" justifyContent="space-between">
      <text fg={palette().muted}>{props.label}</text>
      <text fg={props.accent ?? palette().base}>{props.value}</text>
    </box>
  );
}

// Palette provided to the panel body so `StatRow` can stay presentational.
const paletteCtx = createContext<() => Palette>();

export default Plugin.define({
  id: "opencode-system-stats.tui",
  async setup(context) {
    // Persisted, reactive refresh interval (ms). `storage.store` returns
    // `[state, setState]` where `state` is a reactive store (built-in panels
    // read it as `state.prop`); the second element is the async setter.
    const [settings, setSettings] = context.storage.store("system-stats", {
      initial: {
        refreshMs: 1000,
        theme: "amber" as string,
        posLeft: 1 as number,
        posTop: 1 as number,
        // `scale` is kept in the initial shape only to migrate records written
        // by the old percent-based Size control (see `density` below).
        scale: 100 as number,
        density: "spacious" as Density,
        // Visibility toggles for each stat section. Defaults to all visible;
        // older records without these fields fall back to `true` below.
        showGpu: true as boolean,
        showRam: true as boolean,
        showCpu: true as boolean,
        showDisks: true as boolean,
        showNet: true as boolean,
        // Auto-start the overlay on opencode launch. Defaults to off (panel
        // opened on demand via /system-stats); older records fall back to
        // `false` below.
        autoStart: false as boolean,
      },
    });
    // Persisted theme name. `settings` is a reactive Solid store, so `theme` is
    // read as a property (`settings.theme`), never called — calling it threw
    // "settings.theme is not a function" and the plugin crashed in its slot.
    // Falls back to the default if the stored record predates the theme field.
    const themeName = (): string =>
      (settings.theme as string | undefined) ?? "amber";
    const setTheme = (name: string) =>
      setSettings((draft) => {
        draft.theme = name;
      });
    // A stored name can point at a custom theme that isn't loaded (RPC failed,
    // YAML deleted, dir not set). Reading it directly made the panel title show
    // "undefined" and left every settings chip unselected while the panel
    // silently rendered the amber fallback palette. Resolve to an existing
    // theme; keep the stored name so the original theme takes effect again as
    // soon as a lazy reload finds it.
    const currentTheme = (): string => (THEMES[themeName()] ? themeName() : "amber");
    // Persisted overlay offset from the top-left corner, in cells. Two numbers
    // replace the old single `Position` anchor: they give free placement
    // anywhere; the six corner presets in SettingsBody just set both at once.
    // Falls back to the inset corner if the stored record predates them.
    const posLeft = (): number => (settings.posLeft as number | undefined) ?? 1;
    const posTop = (): number => (settings.posTop as number | undefined) ?? 1;
    const setPosLeft = (v: number) =>
      setSettings((draft) => {
        draft.posLeft = clampInt(v, 0, Number.MAX_SAFE_INTEGER);
      });
    const setPosTop = (v: number) =>
      setSettings((draft) => {
        draft.posTop = clampInt(v, 0, Number.MAX_SAFE_INTEGER);
      });
    // Persisted panel density. Read as a property (reactive store). Older
    // records have no `density`; migrate their numeric `scale` so the panel
    // keeps roughly the same look (80%→compact, 125/150%→spacious).
    const density = (): Density => {
      const stored = settings.density;
      if (
        stored === "compact" ||
        stored === "normal" ||
        stored === "spacious"
      ) {
        return stored;
      }
      const old = Number(settings.scale);
      if (Number.isFinite(old)) {
        if (old < 90) return "compact";
        if (old > 110) return "spacious";
      }
      return "normal";
    };
    const setDensity = (value: Density) =>
      setSettings((draft) => {
        draft.density = value;
      });
    // Visibility toggles for each stat section. Read as accessors so Solid
    // tracks them; fall back to `true` for records written before the fields
    // existed (all sections visible by default).
    const showGpu = (): boolean => (settings.showGpu as boolean | undefined) ?? true;
    const setShowGpu = (v: boolean) =>
      setSettings((draft) => {
        draft.showGpu = v;
      });
    const showRam = (): boolean => (settings.showRam as boolean | undefined) ?? true;
    const setShowRam = (v: boolean) =>
      setSettings((draft) => {
        draft.showRam = v;
      });
    const showCpu = (): boolean => (settings.showCpu as boolean | undefined) ?? true;
    const setShowCpu = (v: boolean) =>
      setSettings((draft) => {
        draft.showCpu = v;
      });
    const showDisks = (): boolean => (settings.showDisks as boolean | undefined) ?? true;
    const setShowDisks = (v: boolean) =>
      setSettings((draft) => {
        draft.showDisks = v;
      });
    const showNet = (): boolean => (settings.showNet as boolean | undefined) ?? true;
    const setShowNet = (v: boolean) =>
      setSettings((draft) => {
        draft.showNet = v;
      });
    // Auto-start the overlay on launch. Read as an accessor so Solid tracks
    // it; older records without the field fall back to `false` (panel opened
    // on demand).
    const autoStart = (): boolean => (settings.autoStart as boolean | undefined) ?? false;
    const setAutoStart = (v: boolean) =>
      setSettings((draft) => {
        draft.autoStart = v;
      });
    // Whether the floating overlay is visible. Ephemeral (not persisted): the
    // panel is opened on demand via /system-stats, like the DebugOverlay.
    // When auto-start is enabled, the panel opens on launch.
    const [visible, setVisible] = createSignal(autoStart());
    // Live panel footprint (cols×rows in cells), reported by the rendered Panel.
    // The settings dialog reads it to resolve the opposite edge for the
    // right/centre/bottom corner presets — those offsets depend on the panel's
    // width/height against the terminal size. Defaults cover the brief window
    // before the first render.
    const [panelMetrics, setPanelMetrics] = createSignal<{
      cols: number;
      rows: number;
    }>({ cols: 40, rows: 20 });
    // Resolved palette — re-derives whenever the theme changes. Falls back to a
    // built-in if a stored/custom name somehow isn't in the map.
    const palette = () => THEMES[currentTheme()]?.p ?? BUILTIN_THEMES.amber.p;
    const refreshMs = () => {
      const ms = Number(settings.refreshMs);
      // Never hand `setInterval` a non-positive/NaN delay: `undefined` is
      // treated as ~1 ms and floods the RPC endpoint (~890 req/s observed).
      return Number.isFinite(ms) && ms > 0 ? ms : 1000;
    };
    const setRefreshMs = (ms: number) =>
      setSettings((draft) => {
        draft.refreshMs = ms;
      });

    // RPC subclient — read fresh `context.client` at call time (server may
    // restart), per RPC docs.
    const rpc = () => context.client.rpc(Stats);

    // RPC calls are location-scoped. Omitting `location` makes the server fall
    // back to its own working directory, which for the background service is
    // `$HOME` — where this project plugin is not registered. The call then
    // fails with `rpc.unavailable` (HTTP 400). Built-in TUI plugins use the
    // same `context.location ?? context.data.location.default()` idiom.
    //
    // `context.location` is reactive to the active session, so viewing a
    // session that belongs to another project would scope the call to a
    // location where this plugin is not registered. Capture the launch
    // location once and prefer it, falling back to the live one.
    const liveLocation = () =>
      context.location ?? context.data.location.default();
    const setupLocation = liveLocation();

    // Custom theme names, reactive so the settings chips re-render once the
    // async RPC load completes. Built-ins are always present.
    const [customThemeNames, setCustomThemeNames] = createSignal<string[]>([]);
    const themeNames = (): string[] => [
      ...Object.keys(BUILTIN_THEMES),
      ...customThemeNames(),
    ];

    const candidateLocations = () => {
      const list = [setupLocation, liveLocation()].filter(
        (loc): loc is NonNullable<typeof loc> => loc != null
      );
      const seen = new Set<string>();
      return list.filter((loc) => {
        const key = loc.directory;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    };

    // Load user custom themes from SYSTEM_STATS_THEME_DIR via the server half.
    // RPC is location-scoped and the call is NOT in the tick loop. It used to
    // try only `setupLocation` once: a failed call (service restarting, stale
    // session location) left built-ins only for the whole TUI lifetime. Retry
    // over the same candidate locations as `stats()` and re-run lazily when the
    // theme selector / settings dialog opens, so it self-heals without a TUI
    // restart. Invalid themes were already filtered on the server side.
    const reloadThemes = async () => {
      let lastError: unknown;
      for (const loc of candidateLocations()) {
        try {
          const loaded = (await rpc().themes(
            {},
            { location: loc },
          )) as unknown as { themes?: CustomTheme[] };
          if (loaded.themes) {
            for (const t of loaded.themes) {
              if (t && t.name && t.palette) {
                THEMES[t.name] = {
                  label: t.label ?? t.name,
                  p: t.palette,
                };
              } else {
                console.warn(
                  "[system-stats] ignoring malformed custom theme from server:",
                  t,
                );
              }
            }
            setCustomThemeNames(
              Object.keys(THEMES).filter(
                (n) => !(n in BUILTIN_THEMES)
              )
            );
          }
          return;
        } catch (err) {
          lastError = err;
          const type =
            err && typeof err === "object" && "type" in err
              ? (err as { type: unknown }).type
              : undefined;
          if (type !== "rpc.unavailable") break;
        }
      }
      console.warn(
        "[system-stats] could not load custom themes, using built-ins:",
        lastError,
      );
    };
    await reloadThemes();

    // Latest snapshot, re-rendered on every change.
    const [latest, setLatest] = createSignal<StatsSnapshot | null>(null);
    const [error, setError] = createSignal<string | null>(null);

    let timerId: ReturnType<typeof setInterval> | undefined;
    let inFlight = false;
    const tick = async () => {
      // nvidia-smi plus the short /proc/stat sampling can take longer than the
      // refresh interval; never let ticks pile up.
      if (inFlight) return;
      inFlight = true;
      try {
        // `stats` declares an empty-object input schema, so it is called with
        // `{}` (the runtime always encodes the argument against that schema).
        // The location travels in the second, non-contract argument.
        let result: StatsSnapshot | undefined;
        let lastError: unknown;
        for (const loc of candidateLocations()) {
          try {
            result = (await rpc().stats(
              {},
              { location: loc }
            )) as unknown as StatsSnapshot;
            break;
          } catch (err) {
            lastError = err;
            // Only a location mismatch is worth the next candidate.
            const type =
              err && typeof err === "object" && "type" in err
                ? (err as { type: unknown }).type
                : undefined;
            if (type !== "rpc.unavailable") throw err;
          }
        }
        if (!result) throw lastError;
        setLatest(result);
        setError(null);
      } catch (err) {
        // Surface the failure in the panel instead of swallowing it: this is
        // what distinguishes "no data yet" from "calls are failing".
        // RPC failures are thrown as plain `{ type, message, data? }` objects,
        // not `Error` instances.
        const message =
          err instanceof Error
            ? err.message
            : err && typeof err === "object" && "message" in err
              ? String((err as { message: unknown }).message)
              : String(err);
        setError(message);
      } finally {
        inFlight = false;
      }
    };

    // Poll only while the overlay is visible: the panel is opened on demand, so
    // there is no reason to hammer nvidia-smi (and the RPC) while it is hidden.
    // Restart the timer whenever refreshMs or visibility changes; clean up on
    // dispose.
    createEffect(() => {
      const ms = refreshMs();
      const shown = visible();
      if (timerId) {
        clearInterval(timerId);
        timerId = undefined;
      }
      if (!shown) return;
      void tick(); // paint a sample immediately on open
      timerId = setInterval(() => void tick(), ms);
      onCleanup(() => {
        if (timerId) {
          clearInterval(timerId);
          timerId = undefined;
        }
      });
    });

    // Command: choose the refresh rate via a dialog.
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "opencode-system-stats.refresh",
          title: "Set stats refresh rate",
          palette: true,
          slash: { name: "system-stats-refresh" },
          run: () => {
            void applyRefreshRate(context, refreshMs, setRefreshMs);
          },
        },
      ],
    }));

    // Command: choose the theme palette via a dialog.
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "opencode-system-stats.theme",
          title: "Set stats theme",
          palette: true,
          slash: { name: "system-stats-theme" },
          run: () => {
            void reloadThemes().then(() =>
              applyTheme(context, currentTheme, setTheme, themeNames),
            );
          },
        },
      ],
    }));

    // Command: open the unified settings dialog (position, size, theme,
    // refresh rate). Position/size need the live panel footprint + terminal
    // size, which only exist inside the dialog, so the dialog is the single
    // place to edit them.
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "opencode-system-stats.position",
          title: "Set stats position",
          palette: true,
          slash: { name: "system-stats-position" },
          run: () => {
            void openSettings();
          },
        },
      ],
    }));

    // Command: toggle the floating overlay open/closed.
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "opencode-system-stats.toggle",
          title: "Toggle system stats",
          palette: true,
          slash: { name: "system-stats" },
          run: () => {
            setVisible((v) => !v);
          },
        },
      ],
    }));

    // Unified settings dialog: refresh rate, theme and position live in ONE
    // window that opens on click of the stats panel (see `Panel`). `dialog.show`
    // renders a custom JSX dialog; `dialog.set` sizes/centers it. Escape or a
    // click outside (or the close button) closes it via `dialog.clear`.
    const openSettings = () => {
      // Lazily re-fetch: a TUI that started while the service was restarting
      // can have an empty custom-theme list. `themeNames()` is reactive, so the
      // chips update as soon as the RPC completes.
      void reloadThemes();
      context.ui.dialog.set({ size: "medium", centered: true });
      context.ui.dialog.show(() => (
        <paletteCtx.Provider value={palette}>
          <SettingsBody
            themeName={currentTheme}
            setTheme={setTheme}
            themeNames={themeNames}
            density={density}
            setDensity={setDensity}
            metrics={panelMetrics}
            posLeft={posLeft}
            setPosLeft={setPosLeft}
            posTop={posTop}
            setPosTop={setPosTop}
            refreshMs={refreshMs}
            setRefreshMs={setRefreshMs}
            showGpu={showGpu}
            setShowGpu={setShowGpu}
            showRam={showRam}
            setShowRam={setShowRam}
            showCpu={showCpu}
            setShowCpu={setShowCpu}
            showDisks={showDisks}
            setShowDisks={setShowDisks}
            showNet={showNet}
            setShowNet={setShowNet}
            autoStart={autoStart}
            setAutoStart={setAutoStart}
          />
        </paletteCtx.Provider>
      ));
    };

    // Floating overlay: appended to the root `app` slot so it can sit anywhere
    // on screen — unlike session.panel, which the host docks or fullscreens.
    // `Panel` renders an absolutely-positioned wrapper via `anchorProps`.
    context.ui.slot({
      append: "app",
      // The slot renderer is wrapped in a try/catch so an unexpected value that
      // somehow reaches a `<text>` (Solid throws
      // "TextNodeRenderable only accepts strings…") is surfaced as a readable
      // line inside the panel instead of aborting the whole `app` slot with a
      // modal crash toast. The panel is already string-safe; this is a safety
      // net that also turns a future crash into a debugging clue.
      render: () => {
        try {
          return (
            <Show when={visible()}>
              <Panel
                latest={latest}
                error={error}
                refreshMs={refreshMs}
                setRefreshMs={setRefreshMs}
                palette={palette}
                themeName={currentTheme}
                density={density}
                setDensity={setDensity}
                metrics={panelMetrics}
                setMetrics={setPanelMetrics}
                posLeft={posLeft}
                posTop={posTop}
                openSettings={openSettings}
                showGpu={showGpu}
                showRam={showRam}
                showCpu={showCpu}
                showDisks={showDisks}
                showNet={showNet}
              />
            </Show>
          );
        } catch (err) {
          const message =
            err instanceof Error
              ? err.message
              : err && typeof err === "object" && "message" in err
                ? String((err as { message: unknown }).message)
                : String(err);
          return <text fg="#ff5555">Stats panel error: {message}</text>;
        }
      },
    });
  },
});

// The panel body. Kept as a component at module scope so it lives outside the
// plugin's setup closure; its reactive reads (`latest`/`refreshMs`) are passed
// in as accessors and read within JSX so Solid tracks them.
//
// Props are read through the props object (`props.latest()`), never
// destructured: destructuring reads once and silently freezes the panel.
function Panel(props: {
  latest: () => StatsSnapshot | null;
  error: () => string | null;
  refreshMs: () => number;
  setRefreshMs: (ms: number) => void;
  palette: () => Palette;
  themeName: () => string;
  density: () => Density;
  setDensity: (v: Density) => void;
  metrics: () => { cols: number; rows: number };
  setMetrics: (m: { cols: number; rows: number }) => void;
  posLeft: () => number;
  posTop: () => number;
  openSettings: () => void;
  showGpu: () => boolean;
  showRam: () => boolean;
  showCpu: () => boolean;
  showDisks: () => boolean;
  showNet: () => boolean;
}) {
  const context = usePlugin();
  // One resize subscription for the whole panel. `useTerminalDimensions` returns
  // an accessor (`() => {width,height}`), not the dimensions themselves.
  const terminal = useTerminalDimensions();
  const latest = props.latest;
  const error = props.error;
  const refreshMs = props.refreshMs;
  const setRefreshMs = props.setRefreshMs;
  const palette = props.palette;
  const themeName = props.themeName;
  const density = props.density;
  const metrics = props.metrics;
  // `setDensity`/`setMetrics` are stable setter functions (not reactive
  // accessors), so destructuring them is safe — same as `setRefreshMs` above.
  const setDensity = props.setDensity;
  const setMetrics = props.setMetrics;
  // `openSettings` is a stable function (created once in setup), so it is safe
  // to destructure here like the other setters above.
  const openSettings = props.openSettings;
  // Position is read (not set) here; setters live in the dialog.
  const posLeft = props.posLeft;
  const posTop = props.posTop;
  // Visibility toggles — read as accessors so Solid tracks them.
  const showGpu = props.showGpu;
  const showRam = props.showRam;
  const showCpu = props.showCpu;
  const showDisks = props.showDisks;
  const showNet = props.showNet;

  // Helper to safely get nested properties with fallbacks
  const safeGet = (obj: any, path: string, fallback: any = "—") => {
    try {
      return path
        .split(".")
        .reduce((current, key) => current?.[key] ?? fallback, obj);
    } catch {
      return fallback;
    }
  };

  // Helper to safely get nested properties with null fallback
  const safeGetNull = (obj: any, path: string) => {
    try {
      return path.split(".").reduce((current, key) => current?.[key], obj);
    } catch {
      return null;
    }
  };

  // Inner padding per side and the bordered frame it adds to the width.
  // Density scales both: `padding` grows the window on all four sides while
  // `sectionGap` is the blank margin above/below each stat section and the
  // footer, so the same preset shrinks/grows width AND height without ever
  // cutting a text row (glyph size is fixed by the terminal).
  const padding = () => PADDING_BY_DENSITY[density()];
  const sectionGap = () => GAP_BY_DENSITY[density()];
  const FRAME = 2; // left + right border

  // Natural content width is clamped to this base range so the panel hugs the
  // widest rendered line instead of wasting horizontal space; density then
  // adds the surrounding padding on top.
  const BASE_MIN_COLS = 32;
  const BASE_MAX_COLS = 52;
  const MIN_COLS = 24;
  const MAX_COLS = 64;

  // Force a re-render once per second so "updated Ns ago" keeps ticking even
  // between successful refreshes. Reads a plain, non-reactive local tick value
  // — registering `now()` below as the tracked dependency makes Solid re-run
  // the surrounding JSX render whenever this clock advances, independent of
  // whether `latest()` itself has changed.
  const [now, setNow] = createSignal(Date.now());
  const clock = setInterval(() => setNow(Date.now()), 1000);
  onCleanup(() => clearInterval(clock));
  const updatedLabel = () => {
    const snap = latest();
    if (!snap) return null;
    const ageSec = Math.max(0, Math.floor((now() - snap.collectedAt) / 1000));
    // Drop the ambiguous "только что" wording; show relative time only once
    // at least a second has passed (the "● LIVE" dot already conveys freshness).
    // Keep it short (`5s`, not `obnovleno 5s nazad`) so the footer never wraps
    // in the panel's narrow content column.
    return ageSec < 1 ? null : `${ageSec}s`;
  };

  // Color a numeric value by severity band. Falls back to muted when unavailable.
  const severity = (
    value: number | null,
    warn: number,
    crit: number
  ): string | undefined => {
    if (value == null) return palette().muted;
    if (value >= crit) return palette().crit;
    if (value >= warn) return palette().warn;
    return palette().base;
  };

  // Safely convert any value to string, handling null/undefined properly
  const safeString = (value: unknown): string => {
    if (value === null || value === undefined) return "—";
    return String(value);
  };

  // Width hugs the widest rendered line so the panel never wastes horizontal
  // space and still wraps gracefully on a tiny window. Each glyph is one cell
  // in the monospace renderer, so string length is a good proxy.
  const contentCols = (): number => {
    const snap = latest();
    if (!snap) return BASE_MIN_COLS;
    const lines: string[] = [];
    if (showGpu()) {
      lines.push(
        `GPU    ${safeString(snap.gpu?.name)}`,
        `  VRAM ${safeString(snap.gpu?.usedMiB)} / ${safeString(snap.gpu?.totalMiB)} MiB`,
        `  Util ${Math.round(snap.gpu?.utilPct ?? 0)}%`,
        `  Temp ${fmtTemp(snap.gpu?.tempC)}`,
      );
    }
    if (showRam()) {
      lines.push(
        `RAM    ${formatGB(snap.ram?.usedBytes)} / ${formatGB(snap.ram?.totalBytes)}`,
        `  Free ${formatGB(snap.ram?.freeBytes)}`,
      );
    }
    if (showCpu()) {
      lines.push(
        `CPU    ${Math.round(snap.cpu?.loadPct ?? 0)}%`,
        `  Temp ${fmtTemp(snap.cpu?.tempC)}`,
      );
    }
    if (showDisks()) {
      lines.push(
        ...(snap.disks ?? []).flatMap((d) => [
          `DISK  ${d.mount}  ${Math.round(d.usedPct)}%  ${formatGB(d.usedBytes)} / ${formatGB(d.totalBytes)}`,
          `  Free ${formatGB(d.freeBytes)}`,
        ]),
      );
    }
    if (showNet()) {
      lines.push(
        `NET   ↓ ${formatBps(snap.net?.rxBps ?? 0)}  ↑ ${formatBps(snap.net?.txBps ?? 0)}`,
      );
    }
    return Math.max(BASE_MIN_COLS, ...lines.map((l) => l.length));
  };
  // Content width (before padding/frame) and the live panel footprint.
  // Both are memos, not plain consts: a Solid component body runs ONCE, so a
  // `const cols = …density()…` would freeze at the first render and
  // `width={cols}` would never change when the user picks another density.
  // Reading `cols()`/`rows()` in the JSX/effect keeps the density (and the
  // content width) tracked.
  const contentWidth = createMemo(() =>
    Math.min(BASE_MAX_COLS, Math.max(BASE_MIN_COLS, contentCols()))
  );
  const cols = createMemo(() =>
    clampInt(
      contentWidth() + padding() * 2 + FRAME,
      MIN_COLS,
      MAX_COLS
    )
  );
  // Content rows: GPU 4 + RAM 2 + CPU 2 + DISK (two per mount: used/total +
  // Free) + NET 1 + footer 1. The bordered frame, vertical padding and the section margins
  // (top+bottom on each box) are added on top. Values never wrap because the
  // width always fits the widest line, so this is exact enough to keep
  // bottom-anchored placements on-screen.
  const rows = createMemo(() => {
    const snap = latest();
    const gpuRows = showGpu() ? 4 : 0;
    const ramRows = showRam() ? 2 : 0;
    const cpuRows = showCpu() ? 2 : 0;
    const diskRows = showDisks() ? (snap?.disks ?? []).length * 2 : 0;
    const netRows = showNet() ? 1 : 0;
    const contentRows = gpuRows + ramRows + cpuRows + diskRows + netRows + 1; // +1 footer
    const sectionCount = [gpuRows, ramRows, cpuRows, diskRows, netRows, 1].filter(Boolean).length;
    return contentRows + padding() * 2 + FRAME + sectionGap() * sectionCount * 2;
  });

  // Report the live footprint so the settings dialog can resolve the opposite
  // edge for the right/centre/bottom corner presets.
  createEffect(() => {
    setMetrics({ cols: cols(), rows: rows() });
  });

  return (
    <paletteCtx.Provider value={palette}>
      {/* Floating overlay at the user-set free offset: the wrapper is absolute
          inside the app slot's flexGrow area and sits `posLeft`/`posTop` cells
          from the top-left corner, clamped on-screen by `overlayProps`. */}
      <box
        {...overlayProps(
          posLeft(),
          posTop(),
          cols(),
          rows(),
          terminal().width,
          terminal().height
        )}
      >
        <Show
          // Compare to `null` (not pass the snapshot itself) so the tree is built
          // once and only its reactive attributes update on each refresh.
          when={latest() !== null}
          fallback={
            <box
              border
              borderStyle="double"
              padding={padding()}
              borderColor={palette().border}
              backgroundColor={palette().bg}
            >
              <text fg={palette().muted}>Collecting stats…</text>
              <Show when={error()}>
                <text fg={palette().crit}>{error()}</text>
              </Show>
            </box>
          }
        >
          <box
            border
            borderStyle="double"
            padding={padding()}
            width={cols()}
            borderColor={palette().border}
            backgroundColor={palette().bg}
            title={" " + safeString((THEMES[themeName()]?.label ?? themeName()) + " ")}
            onMouseUp={() => void openSettings()}
          >
            <Show when={showGpu()}>
              <box flexDirection="column" gap={0} marginY={sectionGap()}>
                <StatRow
                  label="GPU"
                  value={safeString(safeGet(latest(), "gpu.name"))}
                />
                <StatRow
                  label="  VRAM"
                  value={`${safeString(safeGet(latest(), "gpu.usedMiB"))} / ${safeString(safeGet(latest(), "gpu.totalMiB"))} MiB`}
                />
                <StatRow
                  label="  Util"
                  value={`${Math.round(safeGet(latest(), "gpu.utilPct", 0))}%`}
                  accent={severity(safeGetNull(latest(), "gpu.utilPct"), 80, 95)}
                />
                <StatRow
                  label="  Temp"
                  value={fmtTemp(safeGetNull(latest(), "gpu.tempC"))}
                  accent={severity(safeGetNull(latest(), "gpu.tempC"), 85, 95)}
                />
              </box>
            </Show>

            <Show when={showRam()}>
              <box flexDirection="column" gap={0} marginY={sectionGap()}>
                <StatRow
                  label="RAM"
                  value={`${formatGB(safeGet(latest(), "ram.usedBytes"))} / ${formatGB(
                    safeGet(latest(), "ram.totalBytes")
                  )}`}
                />
                <StatRow
                  label="  Free"
                  value={formatGB(safeGet(latest(), "ram.freeBytes"))}
                />
              </box>
            </Show>

            <Show when={showCpu()}>
              <box flexDirection="column" gap={0} marginY={sectionGap()}>
                <StatRow
                  label="CPU"
                  value={`${Math.round(safeGet(latest(), "cpu.loadPct", 0))}%`}
                  accent={severity(safeGetNull(latest(), "cpu.loadPct"), 80, 95)}
                />
                <StatRow
                  label="  Temp"
                  value={fmtTemp(safeGetNull(latest(), "cpu.tempC"))}
                  accent={severity(safeGetNull(latest(), "cpu.tempC"), 80, 95)}
                />
              </box>
            </Show>
            <Show when={showDisks() && (latest()?.disks ?? []).length > 0}>
              <box flexDirection="column" gap={0} marginY={sectionGap()}>
                <For each={latest()?.disks ?? []}>
                  {(d) => (
                    <>
                      <StatRow
                        label={`DISK ${d.mount}`}
                        value={`${Math.round(d.usedPct)}%  ${formatGB(d.usedBytes)} / ${formatGB(d.totalBytes)}`}
                        accent={severity(d.usedPct, 80, 95)}
                      />
                      <StatRow
                        label="  Free"
                        value={formatGB(d.freeBytes)}
                      />
                    </>
                  )}
                </For>
              </box>
            </Show>

            <Show when={showNet()}>
              <box flexDirection="column" gap={0} marginY={sectionGap()}>
                <StatRow
                  label="NET"
                  value={`↓ ${formatBps(safeGet(latest(), "net.rxBps", 0))}  ↑ ${formatBps(safeGet(latest(), "net.txBps", 0))}`}
                />
              </box>
            </Show>

            <box
              marginY={sectionGap()}
              flexDirection="row"
              alignItems="center"
              justifyContent="space-between"
              onMouseUp={() => void openSettings()}
            >
              {/* Live dot — visually separated from the update/refresh text. */}
              <box
                onMouseUp={() => void openSettings()}
              >
                <text fg={palette().accent} attributes={TextAttributes.BOLD}>● LIVE</text>
              </box>
              {/* Relative update time (once at least a second old) + refresh
                  rate. No placeholder dash/dot when the age is unknown: that
                  stray "— ·" used to wrap right after "● LIVE" and look like
                  part of the badge. */}
              <text fg={palette().muted} attributes={TextAttributes.DIM}>
                {updatedLabel() ? `${updatedLabel()} · ` : ""}refresh {safeString(refreshMs())}ms
              </text>
            </box>
          </box>
        </Show>
      </box>
    </paletteCtx.Provider>
  );
}

// A single clickable option chip inside the unified settings dialog. The
// current value is an inverted accent bar with a ▸ mark and bold text; the other
// options are transparent with muted text. Clicking applies the value through
// `onSelect`. The active palette is read from `paletteCtx` (set by the dialog's
// provider) so the highlight matches the panel's own look.
function Option(props: {
  label: string;
  active: boolean;
  onSelect: () => void;
}) {
  const palette = useContext(paletteCtx);
  return (
    <box
      width={26}
      paddingX={1}
      backgroundColor={props.active ? palette().accent : undefined}
      onMouseUp={props.onSelect}
    >
      <text
        fg={props.active ? palette().bg : palette().muted}
        attributes={props.active ? TextAttributes.BOLD : undefined}
      >
        {(props.active ? "▸ " : "  ") + props.label}
      </text>
    </box>
  );
}

// A toggle chip for boolean settings (independent from single-select `Option`).
// Clicking always flips the value; the active state is shown with an inverted
// accent bar and a ▸ mark, just like `Option`.
function Toggle(props: {
  label: string;
  active: boolean;
  onToggle: () => void;
}) {
  const palette = useContext(paletteCtx);
  return (
    <box
      width={26}
      paddingX={1}
      backgroundColor={props.active ? palette().accent : undefined}
      onMouseUp={props.onToggle}
    >
      <text
        fg={props.active ? palette().bg : palette().muted}
        attributes={props.active ? TextAttributes.BOLD : undefined}
      >
        {(props.active ? "▸ " : "  ") + props.label}
      </text>
    </box>
  );
}

// A tiny [-] N [+] stepper for the panel's free offsets (cells from the top-left
// corner). The label names the axis; the centre value is a plain read-only
// field; [-]/[+] nudge it by one cell. Reports each change via `onChange`.
function Stepper(props: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  // Optional upper bound (cells). When set, the + button is disabled at the
  // edge so the panel can't be pushed off-screen.
  max?: number;
}) {
  const palette = useContext(paletteCtx);
  const atMax = () => props.max !== undefined && props.value >= props.max;
  return (
    <box flexDirection="row" alignItems="center" columnGap={0}>
      <text fg={palette().muted} marginTop={0}>
        {props.label}
      </text>
      <box
        onMouseUp={() => props.onChange(props.value - 1)}
        paddingX={1}
        marginLeft={1}
      >
        <text fg={palette().base}>-</text>
      </box>
      <box width={4} textAlign="center" marginLeft={1}>
        <text fg={palette().base}>{props.value}</text>
      </box>
      <box
        onMouseUp={() => {
          if (!atMax()) props.onChange(props.value + 1);
        }}
        paddingX={1}
        marginLeft={1}
      >
        <text fg={atMax() ? palette().muted : palette().base}>+</text>
      </box>
    </box>
  );
}

// The unified settings dialog body: refresh rate, theme and position are all
// edited in ONE window, replacing the three separate `/system-stats-*`
// commands. Each option is a compact one-line chip (two per row); the current
// value is highlighted with an inverted accent bar and a ▸ mark. State is read
// from the live accessors passed in (the same reactive store the panel reads),
// so a change here applies to the panel immediately. `usePlugin` gives the close
// button access to `dialog.clear`.
function SettingsBody(props: {
  themeName: () => string;
  setTheme: (name: string) => void;
  themeNames: () => string[];
  density: () => Density;
  setDensity: (v: Density) => void;
  metrics: () => { cols: number; rows: number };
  posLeft: () => number;
  setPosLeft: (v: number) => void;
  posTop: () => number;
  setPosTop: (v: number) => void;
  refreshMs: () => number;
  setRefreshMs: (ms: number) => void;
  showGpu: () => boolean;
  setShowGpu: (v: boolean) => void;
  showRam: () => boolean;
  setShowRam: (v: boolean) => void;
  showCpu: () => boolean;
  setShowCpu: (v: boolean) => void;
  showDisks: () => boolean;
  setShowDisks: (v: boolean) => void;
  showNet: () => boolean;
  setShowNet: (v: boolean) => void;
  autoStart: () => boolean;
  setAutoStart: (v: boolean) => void;
}) {
  const context = usePlugin();
  const palette = useContext(paletteCtx);
  // Terminal size in columns/rows — needed to resolve the opposite edge for
  // the right/centre/bottom corner presets against the live panel footprint.
  const terminal = useTerminalDimensions();
  const close = () => {
    context.ui.dialog.clear();
  };

  // Which corner the current offsets sit nearest to, so that chip can be
  // highlighted. The offsets are the source of truth; this is just a display
  // hint derived from them.
  // Reset all settings to the defaults: compact size, green phosphor theme,
  // bottom-right corner, all sections visible except DISK and NET, 1000 ms
  // refresh, auto-start off. Position is resolved against the live terminal
  // size and panel footprint (same as the corner presets).
  const resetToDefaults = () => {
    const { cols, rows } = props.metrics();
    const { width, height } = terminal();
    const off = cornerOffsets("bottom-right", cols, rows, width, height);
    props.setRefreshMs(1000);
    props.setTheme("green");
    props.setDensity("compact");
    props.setPosLeft(off.posLeft);
    props.setPosTop(off.posTop);
    props.setShowGpu(true);
    props.setShowRam(true);
    props.setShowCpu(true);
    props.setShowDisks(false);
    props.setShowNet(false);
    props.setAutoStart(false);
  };

  const currentCorner = (): Corner => {
    const { cols, rows } = props.metrics();
    const { width, height } = terminal();
    const offX = props.posLeft();
    const offY = props.posTop();
    const nearTop = offY <= 3;
    const nearBottom = offY >= Math.max(0, height - rows - 3);
    const nearLeft = offX <= 3;
    const nearRight = offX >= width - cols - 3;
    if (nearTop) return nearLeft ? "top-left" : nearRight ? "top-right" : "top-center";
    if (nearBottom)
      return nearLeft ? "bottom-left" : nearRight ? "bottom-right" : "bottom-center";
    // Between top and bottom: decide by horizontal side only.
    return nearLeft ? "top-left" : nearRight ? "top-right" : "top-center";
  };

  return (
    // `width="100%"` fills the host dialog surface (60 cols for "medium"),
    // which otherwise shows as a grey frame around a narrower (50-col) body.
    // The host also prepends one blank row (`paddingTop={1}`); the negative
    // margin pulls this box up so the theme background covers it too.
    <box
      border
      borderStyle="single"
      paddingX={2}
      paddingY={1}
      width="100%"
      marginTop={-1}
      backgroundColor={palette().bg}
      borderColor={palette().border}
      flexDirection="column"
      gap={1}
    >
      {/* Title row + a close button. Escape / click-outside also close it. */}
      <box
        flexDirection="row"
        alignItems="center"
        justifyContent="space-between"
        paddingX={1}
      >
        <text fg={palette().accent} attributes={TextAttributes.BOLD}>◈ Stats settings</text>
        <box onMouseUp={close} paddingX={1}>
          <text fg={palette().muted}>×</text>
        </box>
      </box>

      {/* Refresh rate — click a preset to apply it. */}
      <box flexDirection="column" gap={0}>
        <text fg={palette().base} attributes={TextAttributes.BOLD}>Refresh rate</text>
        <box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
          {PRESETS.map((p) => (
            <Option
              label={p.label}
              active={p.value === props.refreshMs()}
              onSelect={() => props.setRefreshMs(p.value)}
            />
          ))}
        </box>
      </box>

      {/* Theme — click a palette to apply it. */}
      <box flexDirection="column" gap={0}>
        <text fg={palette().base} attributes={TextAttributes.BOLD}>Theme</text>
        <box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
          {props.themeNames().map((name) => (
            <Option
              label={THEMES[name]?.label ?? name}
              active={name === props.themeName()}
              onSelect={() => props.setTheme(name)}
            />
          ))}
        </box>
      </box>

      {/* Density — how much breathing room surrounds the text. Density is the only "zoom" available (OpenTUI renders glyphs at a fixed cell size), so it shrinks/grows the window on all four sides AND between sections, smaller/larger in BOTH dimensions, never clipping a text row.
           renders glyphs at a fixed cell size, so this resizes the panel's
           footprint in columns, not the text. */}
      <box flexDirection="column" gap={0}>
        <text fg={palette().base} attributes={TextAttributes.BOLD}>Density</text>
        <box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
          {DENSITY_OPTIONS.map((d) => (
            <Option
              label={d.label}
              active={d.value === props.density()}
              onSelect={() => props.setDensity(d.value)}
            />
          ))}
        </box>
      </box>

      {/* Position — free placement. The six chips are quick corner presets
           (they set both offsets at once); the steppers set the exact cell
           offset from the top-left corner. The offsets are clamped on-screen
           when the panel renders. */}
      <box flexDirection="column" gap={0}>
        <text fg={palette().base} attributes={TextAttributes.BOLD}>Position</text>
        <box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
          {CORNERS.map((c) => (
            <Option
              label={CORNER_LABELS[c]}
              active={c === currentCorner()}
              onSelect={() => {
                const { cols, rows } = props.metrics();
                const { width, height } = terminal();
                const off = cornerOffsets(c, cols, rows, width, height);
                props.setPosLeft(off.posLeft);
                props.setPosTop(off.posTop);
              }}
            />
          ))}
        </box>
        <box flexDirection="column" gap={0} marginTop={1}>
          <text fg={palette().base} attributes={TextAttributes.BOLD}>Custom position</text>
          <box
            flexDirection="row"
            flexWrap="wrap"
            columnGap={1}
            rowGap={0}
          >
            <Stepper
              label="Left"
              value={props.posLeft()}
              onChange={props.setPosLeft}
              max={Math.max(0, terminal().width - props.metrics().cols)}
            />
            <Stepper
              label="Top"
              value={props.posTop()}
              onChange={props.setPosTop}
              max={Math.max(0, terminal().height - props.metrics().rows)}
            />
          </box>
        </box>
      </box>

      {/* Sections — independent toggles for each stat section. Hidden sections
           are removed from the panel (and its height/width) entirely. */}
      <box flexDirection="column" gap={0}>
        <text fg={palette().base} attributes={TextAttributes.BOLD}>Sections</text>
        <box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
          <Toggle
            label="GPU"
            active={props.showGpu()}
            onToggle={() => props.setShowGpu(!props.showGpu())}
          />
          <Toggle
            label="RAM"
            active={props.showRam()}
            onToggle={() => props.setShowRam(!props.showRam())}
          />
          <Toggle
            label="CPU"
            active={props.showCpu()}
            onToggle={() => props.setShowCpu(!props.showCpu())}
          />
          <Toggle
            label="DISK"
            active={props.showDisks()}
            onToggle={() => props.setShowDisks(!props.showDisks())}
          />
          <Toggle
            label="NET"
            active={props.showNet()}
            onToggle={() => props.setShowNet(!props.showNet())}
          />
        </box>
      </box>

      {/* Auto-start — open the panel on launch. */}
      <box flexDirection="column" gap={0}>
        <text fg={palette().base} attributes={TextAttributes.BOLD}>Auto-start</text>
        <box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
          <Toggle
            label="Open on launch"
            active={props.autoStart()}
            onToggle={() => props.setAutoStart(!props.autoStart())}
          />
        </box>
      </box>

      {/* Reset to defaults — compact size, green phosphor, bottom-right,
           all sections except DISK/NET, 1000 ms, auto-start off. */}
      <box
        flexDirection="row"
        justifyContent="center"
        paddingX={1}
        marginTop={1}
        border
        borderStyle="single"
        borderColor={palette().border}
        onMouseUp={resetToDefaults}
      >
        <text fg={palette().accent} attributes={TextAttributes.BOLD}>↺ Reset to defaults</text>
      </box>
    </box>
  );
}

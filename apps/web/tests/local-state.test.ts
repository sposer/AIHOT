import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import vm from "node:vm";
import {
  applyTheme,
  getDomainPreference,
  getThemePreference,
  KEYS,
  mergeLocalData,
  setDomainPreference,
  setThemePreference,
  startThemeSync,
  THEME_BOOT_SCRIPT,
  THEME_COLORS,
} from "../app/lib/local-state.ts";
import { ENABLED_DOMAIN_KEYS, type DomainKey } from "@aihot/contracts/taxonomy";

const values = new Map<string, string>();
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");

function createBrowserEnv(opts: { dark?: boolean; throwingStorage?: boolean } = {}) {
  let dark = opts.dark ?? false;
  const store = new Map<string, string>();
  const storageListeners = new Set<(event: StorageEvent) => void>();
  const mediaListeners = new Set<() => void>();
  const rootAttrs = new Map<string, string>();
  const metas = [new Map<string, string>([["content", THEME_COLORS.light]]), new Map<string, string>([["content", THEME_COLORS.dark]])];

  const fakeStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };
  const fakeMedia = {
    get matches() { return dark; },
    addEventListener: (_type: string, cb: () => void) => { mediaListeners.add(cb); },
    removeEventListener: (_type: string, cb: () => void) => { mediaListeners.delete(cb); },
  };
  const win = {
    get localStorage() {
      if (opts.throwingStorage) throw new Error("unavailable");
      return fakeStorage;
    },
    matchMedia: () => fakeMedia,
    addEventListener: (type: string, cb: (event: StorageEvent) => void) => {
      if (type === "storage") storageListeners.add(cb);
    },
    removeEventListener: (type: string, cb: (event: StorageEvent) => void) => {
      if (type === "storage") storageListeners.delete(cb);
    },
  };
  const doc = {
    documentElement: {
      getAttribute: (name: string) => rootAttrs.get(name) ?? null,
      setAttribute: (name: string, value: string) => { rootAttrs.set(name, value); },
    },
    querySelectorAll: (selector: string) =>
      selector === 'meta[name="theme-color"]'
        ? metas.map((m) => ({
            getAttribute: (name: string) => m.get(name) ?? null,
            setAttribute: (name: string, value: string) => { m.set(name, value); },
          }))
        : [],
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: win });
  Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
  return {
    store,
    win,
    doc,
    theme: () => rootAttrs.get("data-theme") ?? null,
    metaColors: () => metas.map((m) => m.get("content")),
    setOsDark(next: boolean) {
      dark = next;
      for (const cb of mediaListeners) cb();
    },
    dispatchStorage(key: string | null) {
      const event = { key, storageArea: fakeStorage } as unknown as StorageEvent;
      for (const cb of storageListeners) cb(event);
    },
    listenerCounts: () => ({ storage: storageListeners.size, media: mediaListeners.size }),
  };
}

before(() => Object.defineProperty(globalThis, "window", { configurable: true, value: {
  localStorage: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  },
} }));
after(() => {
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
  if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
  else Reflect.deleteProperty(globalThis, "document");
});

test("navigation preference persists a configured domain or explicit overview without changing other reader data", () => {
  values.set(KEYS.theme, "dark");
  assert.equal(getDomainPreference(), null);
  setDomainPreference("medical");
  assert.equal(values.get(KEYS.domain), "medical");
  assert.equal(getDomainPreference(), "medical");
  setDomainPreference("all");
  assert.equal(getDomainPreference(), "all");
  assert.equal(values.get(KEYS.theme), "dark");
  values.set(KEYS.domain, "removed-domain");
  assert.equal(getDomainPreference(), null);
});

test("disabled preferences stay dormant and return when their configured identity is re-enabled", () => {
  const enabled = ENABLED_DOMAIN_KEYS as DomainKey[];
  const index = enabled.indexOf("medical");
  values.set(KEYS.domain, "medical");
  enabled.splice(index, 1);
  try {
    assert.equal(getDomainPreference(), null);
    assert.equal(values.get(KEYS.domain), "medical");
  } finally {
    enabled.splice(index, 0, "medical");
  }
  assert.equal(getDomainPreference(), "medical");
});

test("unavailable browser storage leaves navigation usable without a stored preference", () => {
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    get localStorage() { throw new Error("unavailable"); },
  } });
  assert.doesNotThrow(() => setDomainPreference("legal"));
  assert.equal(getDomainPreference(), null);
});

test("theme applier syncs data-theme, theme-color metas, OS preference changes, and cross-tab storage events", () => {
  const env = createBrowserEnv({ dark: false });
  const stop = startThemeSync();
  try {
    assert.equal(env.theme(), "light");
    assert.deepEqual(env.metaColors(), [THEME_COLORS.light, THEME_COLORS.light]);

    // System mode follows live OS dark/light switches.
    env.setOsDark(true);
    assert.equal(env.theme(), "dark");
    assert.deepEqual(env.metaColors(), [THEME_COLORS.dark, THEME_COLORS.dark]);

    // Explicit user preference overrides OS changes.
    setThemePreference("light");
    assert.equal(getThemePreference(), "light");
    assert.equal(env.theme(), "light");
    assert.deepEqual(env.metaColors(), [THEME_COLORS.light, THEME_COLORS.light]);
    env.setOsDark(false);
    env.setOsDark(true);
    assert.equal(env.theme(), "light");

    // Returning to system mode resumes following OS preference.
    setThemePreference(null);
    assert.equal(getThemePreference(), null);
    assert.equal(env.theme(), "dark");
    assert.deepEqual(env.metaColors(), [THEME_COLORS.dark, THEME_COLORS.dark]);

    // Cross-tab storage updates apply immediately to the document root.
    env.store.set(KEYS.theme, "light");
    env.dispatchStorage(KEYS.theme);
    assert.equal(env.theme(), "light");
    assert.deepEqual(env.metaColors(), [THEME_COLORS.light, THEME_COLORS.light]);

    // Cross-tab storage clear falls back to the current OS preference.
    env.store.clear();
    env.dispatchStorage(null);
    assert.equal(env.theme(), "dark");
    assert.deepEqual(env.metaColors(), [THEME_COLORS.dark, THEME_COLORS.dark]);
  } finally {
    stop();
  }
  assert.deepEqual(env.listenerCounts(), { storage: 0, media: 0 });
});

test("importing local data applies an adopted theme immediately when none was set", () => {
  const env = createBrowserEnv({ dark: false });
  applyTheme();
  assert.equal(env.theme(), "light");

  const report = mergeLocalData({ starred: [], read: [], theme: "dark" });
  assert.equal(report.themeApplied, true);
  assert.equal(env.theme(), "dark");
  assert.deepEqual(env.metaColors(), [THEME_COLORS.dark, THEME_COLORS.dark]);
});

test("boot script honours OS dark mode even when localStorage throws and respects stored overrides", () => {
  const blocked = createBrowserEnv({ dark: true, throwingStorage: true });
  vm.runInNewContext(THEME_BOOT_SCRIPT, {
    window: blocked.win,
    document: blocked.doc,
    get localStorage() { throw new Error("SecurityError"); },
  });
  assert.equal(blocked.theme(), "dark");
  // Pre-hydration script leaves SSR media metas intact; applyTheme syncs them after hydration.
  assert.deepEqual(blocked.metaColors(), [THEME_COLORS.light, THEME_COLORS.dark]);

  const legacy = createBrowserEnv({ dark: true });
  legacy.store.set(KEYS.theme, '"light"');
  vm.runInNewContext(THEME_BOOT_SCRIPT, {
    window: legacy.win,
    document: legacy.doc,
    localStorage: legacy.win.localStorage,
  });
  assert.equal(legacy.theme(), "light");
  assert.deepEqual(legacy.metaColors(), [THEME_COLORS.light, THEME_COLORS.dark]);
});

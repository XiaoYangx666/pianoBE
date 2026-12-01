import { expect, mock, test } from "bun:test";
import { orderVfxPlugins, registerVfxPlugin, vfxRegistry } from "@piano/vfx";
import { BUILTIN_PLUGINS } from "@piano/plugins";

const key = "pbe:vfx_themes";
const properties = new Map<string, unknown>();
mock.module("@minecraft/server", () => ({
    world: {
        getDynamicProperty: (name: string) => properties.get(name),
        setDynamicProperty: (name: string, value: unknown) => {
            if (value === undefined) properties.delete(name);
            else properties.set(name, value);
        },
    },
}));

const { loadVfxThemes, repairVfxThemes, saveVfxTheme } = await import("../src/platform/storage/vfxPresets");
for (const plugin of orderVfxPlugins(BUILTIN_PLUGINS)) {
    if (!vfxRegistry.hasPlugin(plugin.manifest.id)) registerVfxPlugin(plugin);
}
const theme = { layers: [{ effect: "starfield", color: "#8EB8FF", level: 60 }] };

test("invalid entries do not hide healthy themes or prevent saving and targeted deletion", () => {
    properties.set(key, JSON.stringify({ healthy: theme, broken: { layers: [] } }));
    expect([...loadVfxThemes().keys()]).toEqual(["healthy"]);

    const healthy = loadVfxThemes().get("healthy")!;
    saveVfxTheme("new_theme", healthy);
    expect(JSON.parse(properties.get(key) as string).broken).toEqual({ layers: [] });
    expect(repairVfxThemes()).toBe(false);

    saveVfxTheme("broken", undefined);
    expect([...loadVfxThemes().keys()]).toEqual(["healthy", "new_theme"]);
    expect(JSON.parse(properties.get(key) as string)).not.toHaveProperty("broken");
});

test("unreadable storage remains intact until explicitly repaired", () => {
    properties.set(key, "{");
    expect(loadVfxThemes().size).toBe(0);
    expect(() => saveVfxTheme("broken", undefined)).toThrow("repair-themes");
    expect(properties.get(key)).toBe("{");

    expect(repairVfxThemes()).toBe(true);
    expect(properties.has(key)).toBe(false);
    saveVfxTheme("broken", undefined);
    expect(properties.get(key)).toBe("{}");
});

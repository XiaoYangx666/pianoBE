import { world } from "@minecraft/server";
import { isVfxTheme, validateVfxTheme, type VfxTheme } from "@piano/vfx";

const key = "pbe:vfx_themes";
const themeName = /^[a-z][a-z0-9_-]{0,23}$/;

/** Undefined represents an unreadable store, which needs explicit repair. */
function readVfxThemeEntries(): Map<string, unknown> | undefined {
    const stored = world.getDynamicProperty(key);
    if (stored === undefined) return new Map();
    if (typeof stored !== "string") return;
    let data: unknown;
    try { data = JSON.parse(stored); }
    catch { return; }
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    return new Map(Object.entries(data).filter(([name]) => themeName.test(name)));
}

export function loadVfxThemes(): Map<string, VfxTheme> {
    const themes = new Map<string, VfxTheme>();
    for (const [name, theme] of readVfxThemeEntries() ?? []) {
        try { themes.set(name, validateVfxTheme(theme)); }
        catch { /* Keep the stored entry available for save/remove. */ }
    }
    return themes;
}

export function repairVfxThemes(): boolean {
    if (readVfxThemeEntries() !== undefined) return false;
    world.setDynamicProperty(key, undefined);
    return true;
}

export function saveVfxTheme(name: string, theme: VfxTheme | undefined) {
    if (!themeName.test(name) || (theme !== undefined && isVfxTheme(name))) {
        throw new Error("主题名需以英文字母开头，最多 24 字符，内置主题名保留");
    }
    const entries = readVfxThemeEntries();
    if (!entries) throw new Error("自定义主题存储无法读取，使用 repair-themes 清理损坏数据后再试");
    if (theme) {
        if (!entries.has(name) && entries.size >= 12) throw new Error("当前世界自定义主题已达 12 个");
        entries.set(name, theme);
    } else {
        entries.delete(name);
    }
    const serialized = JSON.stringify(Object.fromEntries(entries));
    if (serialized.length > 28_000) throw new Error("主题超过世界存储预算");
    world.setDynamicProperty(key, serialized);
}

import { expect, mock, test } from "bun:test";
import { RuntimeScope } from "@begame/minecraft/scope";
import { SWEEP_INTERVAL } from "../src/app/pianoConfig";

let tick = 0;
const scheduled = new Set<() => void>();
const intervals = new Map<number, () => void>();
const hostScope = new RuntimeScope({
    now: () => tick,
    schedule: (_delay, callback) => {
        scheduled.add(callback);
        return { cancel: () => scheduled.delete(callback) };
    },
    interval: (delay, callback) => {
        intervals.set(delay, callback);
        return { cancel: () => intervals.delete(delay) };
    },
});
mock.module("@platform/host", () => ({ hostScope }));

const anchor = { x: 0, y: 64, z: 0 };
const center = { x: 0, y: 64, z: .5 };
let loaded = false;
let anchorPresent = true;
let near = false;
function pianoBlock(typeId: string, x: number) {
    return {
        typeId,
        isValid: true,
        location: { ...anchor, x },
        get dimension() { return home; },
        permutation: { type: { id: typeId }, getState: () => "north" },
    };
}
const home = {
    id: "minecraft:overworld",
    isChunkLoaded: () => loaded,
    getBlock: ({ x }: { x: number }) => x === 0
        ? pianoBlock(anchorPresent ? "pbe:piano_left" : "minecraft:air", x)
        : pianoBlock("pbe:piano_right", x),
};
let onEntityLoad: (event: { entity: unknown }) => void;
mock.module("@minecraft/server", () => ({
    system: { get currentTick() { return tick; } },
    world: {
        getAllPlayers: () => near ? [{ dimension: home, location: anchor }] : [],
        getDimension: (name: string) => {
            expect(name).toBe("overworld");
            return home;
        },
        afterEvents: {
            entityLoad: { subscribe: (listener: typeof onEntityLoad) => { onEntityLoad = listener; }, unsubscribe() {} },
            playerButtonInput: { subscribe() {}, unsubscribe() {} },
        },
    },
    EntityComponentTypes: { Inventory: "minecraft:inventory" },
    EquipmentSlot: { Mainhand: "Mainhand" },
    ButtonState: { Pressed: "Pressed" },
    InputButton: { Sneak: "Sneak" },
    ItemStack: class {},
    BlockPermutation: class {},
}));

const verify = mock(() => "complete");
mock.module("@app/PianoRuntime", () => ({
    PianoRuntime: class {
        constructor(readonly location: unknown) {}
        verify = verify;
        ensureVisual() {}
        isAlive() { return true; }
        checkpoint() {}
        refreshScreen() {}
    },
    pianoCenter: () => center,
}));

const { pianoWorld } = await import("../src/app/PianoWorld");
const { resolveInstrument } = await import("../src/platform/assembly");

function sweep() {
    tick += SWEEP_INTERVAL;
    intervals.get(SWEEP_INTERVAL)!();
}

function loadMovedDisplay() {
    const entity = {
        id: "display",
        typeId: "pbe:piano_display",
        isValid: true,
        dimension: { id: "minecraft:nether" },
        location: { x: 700, y: 64, z: 700 },
        getDynamicProperty: (key: string) => key === "pbe:anchor" ? anchor : home.id,
        teleport(point: typeof center, options: { dimension: typeof home; rotation: { y: number } }) {
            this.dimension = options.dimension;
            this.location = point;
            expect(options.rotation.y).toBe(180);
        },
        remove() { this.isValid = false; },
    };
    onEntityLoad({ entity });
    for (const callback of [...scheduled]) {
        scheduled.delete(callback);
        callback();
    }
    return entity;
}

test("a moved display waits for its owner chunk and returns even without a nearby player", () => {
    const entity = loadMovedDisplay();
    expect(entity.dimension.id).toBe("minecraft:nether");
    loaded = true;
    sweep();
    expect(entity.isValid).toBe(true);
    expect(entity.dimension.id).toBe(home.id);
    expect(entity.location).toEqual(center);
});

test("an orphan is removed when its original chunk becomes available", () => {
    loaded = false;
    anchorPresent = false;
    const entity = loadMovedDisplay();
    expect(entity.isValid).toBe(true);
    loaded = true;
    sweep();
    expect(entity.isValid).toBe(false);
});

test("ticks from different parts only enter the runtime once per sweep", () => {
    loaded = true;
    anchorPresent = true;
    near = true;
    sweep();
    const left = resolveInstrument(home.getBlock({ x: 0 }) as never)!;
    const right = resolveInstrument(home.getBlock({ x: -1 }) as never)!;
    verify.mockClear();
    for (let i = 0; i < 14; i++) {
        pianoWorld.blockTick(left);
        pianoWorld.blockTick(right);
    }
    expect(verify).toHaveBeenCalledTimes(1);
    sweep();
    const before = verify.mock.calls.length;
    pianoWorld.blockTick(right);
    expect(verify).toHaveBeenCalledTimes(before + 1);
});

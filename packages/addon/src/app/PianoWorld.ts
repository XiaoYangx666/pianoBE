import { hostScope } from "@platform/host";
import { createLogger } from "@runtime/log";
import { PianoScope } from "@runtime/scope";
import { ButtonState, InputButton, Player, Vector3, system, world } from "@minecraft/server";
import type { Entity, EntityLoadAfterEvent, PlayerButtonInputAfterEvent } from "@minecraft/server";
import { grandDefinition } from "@domain/instrument/definition";
import {
    destroyInstrument, inspectInstrument, instrumentDestroyed, instrumentKey, instrumentPlaced,
    type InstrumentLocation, resolveInstrument,
} from "@platform/assembly";
import {
    displayAnchor, displayAnchorDimension, PIANO_DISPLAY, pianoDisplayType, reconcilePianoVisual,
    removeDormantDisplay, removeDuplicateDisplay, removePianoDisplay, SCORE_MOUNTED, SCORE_STAND_ENTITY,
} from "@platform/display";
import { hitsGrandPanel, pickScorePage, pickPianoKey, pickPianoMenu, pickPianoPanel, pianoEye, pianoRay } from "@domain/geometry/keyRay";
import { PianoRuntime, pianoCenter } from "@app/PianoRuntime";
import { playerVelocity } from "@app/playerSound";
import { animateMidiPerformance, animatePianoPress, MIDI_PERFORMANCE_INTERVAL } from "@app/playerPerformance";
import { isUnloadedChunkError } from "@platform/errors";
import { processNote } from "@domain/util/note";
import { Signal } from "@domain/util/signal";
import { SWEEP_INTERVAL, UNLOAD_GRACE, VIEW_RANGE_SQUARED } from "@app/pianoConfig";

const log = createLogger("piano");

class PianoWorld {
    readonly created = new Signal<PianoRuntime>();
    private readonly pianos = new Map<string, PianoRuntime>();
    private readonly active = new Set<PianoRuntime>();
    private readonly deferredVisuals = new Map<string, Entity>();
    private readonly checkedBlockTicks = new Set<string>();
    private nearby = new Map<string, Vector3[]>();
    private inputTick = -1;
    private readonly handled = new Set<string>();
    private readonly scope = new PianoScope(hostScope, "world");

    constructor() {
        this.scope.own("placed", instrumentPlaced.subscribe(location => this.get(location)));
        this.scope.own("destroyed", instrumentDestroyed.subscribe(location => this.unload(location, true)));
        this.scope.interval(SWEEP_INTERVAL, () => this.sweep());
        this.scope.interval(1, () => this.tick());
        const onEntityLoad = ({ entity }: EntityLoadAfterEvent) => {
            if (entity.typeId !== SCORE_STAND_ENTITY && entity.typeId !== PIANO_DISPLAY &&
                entity.typeId !== grandDefinition.displayId) return;
            this.scope.schedule(1, () => this.checkLoadedVisual(entity));
        };
        world.afterEvents.entityLoad.subscribe(onEntityLoad);
        this.scope.own("entityLoad", () => world.afterEvents.entityLoad.unsubscribe(onEntityLoad));
        const onScoreInput = ({ player, button, newButtonState }: PlayerButtonInputAfterEvent) => {
            if (button === InputButton.Sneak && newButtonState === ButtonState.Pressed) this.turnScoreFromView(player);
        };
        world.afterEvents.playerButtonInput.subscribe(onScoreInput);
        this.scope.own("scoreInput", () => world.afterEvents.playerButtonInput.unsubscribe(onScoreInput));
        this.scope.own("deferredVisuals", () => this.deferredVisuals.clear());
    }

    private checkLoadedVisual(entity: Entity) {
        const id = entity.id;
        try {
            if (this.reconcileLoadedVisual(entity)) this.deferredVisuals.delete(id);
            else this.deferredVisuals.set(id, entity);
        } catch (error) {
            if (isUnloadedChunkError(error) && entity.isValid) this.deferredVisuals.set(id, entity);
            else {
                this.deferredVisuals.delete(id);
                if (entity.isValid) log.warn("恢复已加载的钢琴显示失败", error, { entity: id });
            }
        }
    }

    private reconcileLoadedVisual(entity: Entity): boolean {
        if (!entity.isValid) return true;
        const isScore = entity.typeId === SCORE_STAND_ENTITY;
        const pos = displayAnchor(entity);
        if (!pos || (isScore && entity.getProperty(SCORE_MOUNTED) !== true)) {
            removePianoDisplay(entity);
            return true;
        }
        const ownerDimension = displayAnchorDimension(entity);
        const currentDimension = entity.dimension;
        const dimension = ownerDimension && ownerDimension !== currentDimension.id
            ? world.getDimension(ownerDimension.replace(/^minecraft:/, ""))
            : currentDimension;
        if (!dimension.isChunkLoaded(pos)) return false;

        const block = dimension.getBlock(pos);
        if (!block?.isValid) return false;
        const location = resolveInstrument(block);
        if (!location || (!isScore && pianoDisplayType(location) !== entity.typeId) ||
            location.pos.x !== pos.x || location.pos.y !== pos.y || location.pos.z !== pos.z) {
            removePianoDisplay(entity);
            return true;
        }
        const integrity = inspectInstrument(location);
        if (integrity === "unloaded") return false;
        const center = pianoCenter(location);
        reconcilePianoVisual(entity, location, center);
        if (integrity === "incomplete") {
            destroyInstrument(location, false);
            if (entity.isValid) removePianoDisplay(entity);
            return true;
        }
        const current = this.pianos.get(instrumentKey(dimension, pos)) ?? (this.isNear(location) ? this.get(location) : undefined);
        if (!entity.isValid) return true;
        if (isScore) {
            if ((current?.scoreId && current.scoreId !== entity.id) || current?.settings?.scoreMounted === false) {
                removePianoDisplay(entity);
            }
        } else {
            const keep = current?.displayEntity;
            if (keep && keep.id !== entity.id) return removeDuplicateDisplay(entity, keep, location, center);
        }
        return true;
    }

    get(location: InstrumentLocation, repairIncomplete = false): PianoRuntime | undefined {
        const key = instrumentKey(location.dimension, location.pos);
        let piano = this.pianos.get(key);
        if (piano && (!piano.isAlive() || piano.location.direction !== location.direction ||
            pianoDisplayType(piano.location) !== pianoDisplayType(location))) {
            this.unload(piano.location, true);
            piano = undefined;
        }
        const tick = system.currentTick;
        if (!piano) {
            const runtime = new PianoRuntime(
                location,
                () => this.active.add(runtime),
                (player, midis) => animatePianoPress(player, runtime, midis),
            );
            const integrity = runtime.verify(tick);
            if (integrity !== "complete") {
                runtime.dispose(false);
                if (repairIncomplete && integrity === "incomplete") destroyInstrument(location, false);
                return;
            }
            this.pianos.set(key, runtime);
            this.created.publish(runtime);
            piano = runtime;
        } else {
            const integrity = piano.verify(tick);
            if (integrity !== "complete") {
                if (repairIncomplete && integrity === "incomplete") destroyInstrument(location, false);
                return;
            }
        }
        piano.lastNearby = tick;
        piano.ensureVisual(tick);
        return piano;
    }

    blockTick(location: InstrumentLocation) {
        if (!this.isNear(location)) return;
        // Any surviving cell can discover a piano whose anchor was removed.
        const key = instrumentKey(location.dimension, location.pos);
        if (this.checkedBlockTicks.has(key)) return;
        this.checkedBlockTicks.add(key);
        this.get(location, true);
    }

    beginInteraction(player: Player) {
        if (this.inputTick !== system.currentTick) {
            this.inputTick = system.currentTick;
            this.handled.clear();
        }
        if (this.handled.has(player.id)) return false;
        this.handled.add(player.id);
        return true;
    }

    interactFromView(player: Player, piano: PianoRuntime) {
        const ray = pianoRay(piano.center, piano.right, player.getHeadLocation(), player.getViewDirection());
        const midi = pickPianoKey(ray, 4, midi => piano.isKeyDown(midi), piano.hitModel);
        if (midi !== undefined) {
            piano.playManualNotes(player, [processNote(midi, false)], playerVelocity(player, piano));
            return "key";
        }
        const grand = !piano.hasScreen;
        const page = piano.scoreId ? pickScorePage(ray, grand) : undefined;
        if (page) {
            piano.turnScore(page.spread);
            return "score";
        }
        if (grand) return hitsGrandPanel(ray) ? "panel" : undefined;
        const button = pickPianoMenu(ray, 4, piano.hitModel);
        if (button) return button;
        // 触屏玩家常点在模型空档上，完全没命中琴体盒时也开面板。
        return pickPianoPanel(ray, 4, piano.hitModel) === "case" ? undefined : "panel";
    }

    private turnScoreFromView(player: Player) {
        const dimension = player.dimension;
        const head = player.getHeadLocation();
        const view = player.getViewDirection();
        let target: { piano: PianoRuntime; spread: 0 | 1; distance: number } | undefined;
        for (const piano of this.pianos.values()) {
            if (piano.location.dimension.id !== dimension.id || Math.abs(head.x - piano.center.x) > 5 ||
                Math.abs(head.z - piano.center.z) > 5 || !piano.scoreId) continue;
            const ray = pianoRay(piano.center, piano.right, head, view);
            const page = pickScorePage(ray, !piano.hasScreen, target?.distance ?? 4);
            if (page) target = { piano, ...page };
        }
        if (!target || target.piano.verify(system.currentTick) !== "complete") return;
        // The zero-hitbox stand can be read against open air. Check world
        // occlusion independently of the cabinet's precise boxes above.
        const obstacle = dimension.getBlockFromRay(pianoEye(head), view, { maxDistance: target.distance });
        if (obstacle) {
            const owner = resolveInstrument(obstacle.block);
            const { location } = target.piano;
            if (!owner || instrumentKey(owner.dimension, owner.pos) !== instrumentKey(location.dimension, location.pos)) return;
        }
        if (this.beginInteraction(player)) target.piano.turnScore(target.spread);
    }

    private isNear({ dimension, pos }: InstrumentLocation) {
        return this.nearby.get(dimension.id)?.some(player =>
            (player.x - pos.x) ** 2 + (player.y - pos.y) ** 2 + (player.z - pos.z) ** 2 <= VIEW_RANGE_SQUARED
        ) ?? false;
    }

    private unload(location: InstrumentLocation, removeVisual: boolean) {
        const { dimension, pos } = location;
        const key = instrumentKey(dimension, pos);
        const piano = this.pianos.get(key);
        if (!piano) {
            if (removeVisual) {
                try {
                    removeDormantDisplay(location, pianoCenter(location));
                } catch (error) {
                    log.warn("清理显示实体失败", error, {
                        piano: instrumentKey(location.dimension, location.pos),
                    });
                }
            }
            return;
        }
        this.pianos.delete(key);
        this.active.delete(piano);
        try {
            piano.dispose(removeVisual);
        } catch (error) {
            log.warn("运行时卸载失败", error, { piano: key });
        }
    }

    private sweep() {
        this.checkedBlockTicks.clear();
        const nearby = new Map<string, Vector3[]>();
        for (const player of world.getAllPlayers()) {
            const id = player.dimension.id;
            const group = nearby.get(id) ?? [];
            group.push(player.location);
            nearby.set(id, group);
        }
        this.nearby = nearby;
        for (const entity of this.deferredVisuals.values()) this.checkLoadedVisual(entity);
        const tick = system.currentTick;
        for (const piano of this.pianos.values()) {
            try {
                const integrity = piano.verify(tick);
                if (integrity === "incomplete") {
                    // 被外部破坏成残缺组合时，先把内置音乐/卡片退出来再清理显示实体。
                    try { destroyInstrument(piano.location, false); } catch { /* 稍后重试 */ }
                    this.unload(piano.location, true);
                } else if (integrity === "unloaded") this.unload(piano.location, false);
                else {
                    if (this.isNear(piano.location)) {
                        piano.lastNearby = tick;
                        piano.ensureVisual(tick);
                    } else if (tick - piano.lastNearby >= UNLOAD_GRACE) {
                        this.unload(piano.location, false);
                        continue;
                    }
                    piano.checkpoint();
                    piano.refreshScreen();
                }
            } catch (error) {
                const pianoId = instrumentKey(piano.location.dimension, piano.location.pos);
                if (!isUnloadedChunkError(error)) log.warn("钢琴运行时扫描失败", error, { piano: pianoId });
                try {
                    this.unload(piano.location, false);
                } catch (cleanupError) {
                    log.warn("运行时清理失败", cleanupError, { piano: pianoId });
                }
            }
        }
    }

    private tick() {
        const tick = system.currentTick;
        const now = Date.now();
        for (const piano of this.active) {
            try {
                const integrity = piano.verify(tick);
                if (integrity === "incomplete") {
                    try { destroyInstrument(piano.location, false); } catch { /* 稍后重试 */ }
                    this.unload(piano.location, true);
                }
                else if (integrity === "unloaded") piano.holdPlaybackClock(now);
                else {
                    const { active, midiNotes } = piano.tick(tick, now);
                    if (!active) this.active.delete(piano);
                    if (midiNotes !== undefined && (midiNotes.length > 0 || tick % MIDI_PERFORMANCE_INTERVAL === 0)) {
                        animateMidiPerformance(piano, midiNotes);
                    }
                }
            } catch (error) {
                // 区块卸载后访问位置失败是正常现象：直接结束该运行时，等区块
                // 重新加载时再从组装体恢复，不需要专门轮询区块是否加载。
                const pianoId = instrumentKey(piano.location.dimension, piano.location.pos);
                if (!isUnloadedChunkError(error)) log.warn("钢琴运行时更新失败", error, { piano: pianoId });
                // Rebuild from the assembly on the next interaction/sweep instead
                // of leaving a runtime that is loaded but no longer ticked.
                try {
                    this.unload(piano.location, false);
                } catch (cleanupError) {
                    log.warn("运行时清理失败", cleanupError, { piano: pianoId });
                }
            }
        }
    }

    debugDump() {
        return [`Piano runtime: ${this.pianos.size} loaded, ${this.active.size} active`,
            ...Array.from(this.pianos.values(), piano => piano.describe())].join("\n");
    }
}

export const pianoWorld = new PianoWorld();

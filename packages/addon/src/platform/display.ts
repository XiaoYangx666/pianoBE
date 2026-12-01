import { reportDiagnostic } from "@piano/core";
import { reconcileEntityTransform, releaseVisual } from "@begame/minecraft";
import { Entity, EntityComponentTypes, Vector3, system } from "@minecraft/server";
import { instrumentKey, type InstrumentLocation } from "@platform/instrumentLocation";
import type { Cardinal_Direction } from "@domain/types";
import type { PlaybackRecord } from "@domain/playback/playbackRecord";
import { PlaybackStore } from "@platform/storage/playbackStore";
import { readPianoSettings, type PianoSettings } from "@domain/piano/settings";
import { grandDefinition } from "@domain/instrument/definition";
import { RightOffsets } from "@domain/geometry/offsets";
import { scoreStandOffset } from "@domain/geometry/keyRay";
import { isMusicCard, type ItemSlot, containerItemSlot } from "@platform/storage/cardItem";
import { CARD_SLOT_INDEX } from "@platform/storage/cardSlot";

export const PIANO_DISPLAY = "pbe:piano_display";
export const SCORE_STAND_ENTITY = "pbe:grand_score";
export const SCORE_SPREAD = "pbe:score_spread";
export const SCORE_MOUNTED = "pbe:score_mounted";
export const SCORE_VARIANT = "pbe:score_variant";
export const CARD_INSERTED = "pbe:card_inserted";
const SCORE_GRAND = "pbe:score_grand";
export function pianoDisplayType(location: InstrumentLocation) {
    return location.definition?.displayId ?? PIANO_DISPLAY;
}
const ANCHOR = "pbe:anchor";
const ANCHOR_DIMENSION = "pbe:anchor_dimension";
const SETTINGS = "pbe:settings_v1";
const LOWEST_KEY = 21;
const KEY_COUNT = 88;
const KEYS_PER_MASK = 11;
const MASK_COUNT = KEY_COUNT / KEYS_PER_MASK;
const STRIKE_SHIFT = KEYS_PER_MASK;
const DOWN_MASK = (1 << KEYS_PER_MASK) - 1;

// Entity yaw 0 points south. The north block permutation faces north.
const YAW: Record<Cardinal_Direction, number> = { north: 180, west: 90, south: 0, east: -90 };

export function displayAnchor(entity: Entity): Vector3 | undefined {
    const anchor = entity.getDynamicProperty(ANCHOR);
    return typeof anchor === "object" ? anchor : undefined;
}

export function displayAnchorDimension(entity: Entity): string | undefined {
    const id = entity.getDynamicProperty(ANCHOR_DIMENSION);
    return typeof id === "string" ? id : undefined;
}

function scoreStandPoint(location: InstrumentLocation, center: Vector3): Vector3 {
    const offset = scoreStandOffset(RightOffsets[location.direction], location.definition === grandDefinition);
    return { x: center.x + offset.x, y: center.y + offset.y, z: center.z + offset.z };
}

export function reconcilePianoVisual(entity: Entity, location: InstrumentLocation, center: Vector3) {
    const point = entity.typeId === SCORE_STAND_ENTITY ? scoreStandPoint(location, center) : center;
    const yaw = YAW[location.direction];
    if (entity.dimension.id !== location.dimension.id) {
        entity.teleport(point, { dimension: location.dimension, rotation: { x: 0, y: yaw } });
    } else {
        reconcileEntityTransform(entity, point, yaw);
    }
    if (displayAnchorDimension(entity) !== location.dimension.id) {
        entity.setDynamicProperty(ANCHOR_DIMENSION, location.dimension.id);
    }
}

const boundDisplays = new Map<string, PianoDisplay>();

function ownedDisplays(location: InstrumentLocation, point: Vector3, type = pianoDisplayType(location), maxDistance = .25) {
    const { dimension, pos } = location;
    return dimension.getEntities({ type, location: point, maxDistance })
        .filter(candidate => {
            const anchor = displayAnchor(candidate);
            return anchor?.x === pos.x && anchor.y === pos.y && anchor.z === pos.z &&
                (displayAnchorDimension(candidate) ?? dimension.id) === dimension.id;
        });
}

/** 找到这架钢琴当前的显示实体（未加载返回 undefined）。 */
export function pianoDisplayEntity(location: InstrumentLocation, point: Vector3): Entity | undefined {
    try {
        const bound = boundDisplays.get(instrumentKey(location.dimension, location.pos))?.entity;
        if (bound?.isValid && bound.typeId === pianoDisplayType(location)) return bound;
        return ownedDisplays(location, point)[0];
    } catch {
        return undefined;
    }
}

/** 显示实体上的卡槽槽位（真实 ItemStack 容器）。 */
export function cardSlotOf(entity: Entity): ItemSlot | undefined {
    try {
        const container = displayInventory(entity);
        return container ? containerItemSlot(container, CARD_SLOT_INDEX) : undefined;
    } catch {
        return undefined;
    }
}

function displayInventory(entity: Entity) {
    const container = entity.getComponent(EntityComponentTypes.Inventory)?.container;
    return container?.isValid ? container : undefined;
}

export function readCardFromDisplay(entity: Entity) {
    const item = cardSlotOf(entity)?.read();
    return isMusicCard(item) ? item : undefined;
}

/** 从显示实体上摘走卡槽物品（拆琴/迁移用）。 */
export function takeCardFromDisplay(entity: Entity) {
    const card = readCardFromDisplay(entity);
    if (!card) return undefined;
    cardSlotOf(entity)?.write(undefined);
    return card;
}

/** 插卡视觉反馈：实体属性驱动客户端表现。 */
export function setCardInserted(entity: Entity, inserted: boolean) {
    try {
        entity.setProperty(CARD_INSERTED, inserted ? 2 : 1);
    } catch {
        // 旧资源包没有该属性时忽略。
    }
}

export function removeDormantDisplay(location: InstrumentLocation, point: Vector3) {
    if (!location.dimension.isChunkLoaded(point)) return;
    try {
        for (const entity of ownedDisplays(location, point)) removePianoDisplay(entity);
    } finally {
        removeScoreStand(location, point);
    }
}

export function removeScoreStand(location: InstrumentLocation, point: Vector3) {
    if (!location.dimension.isChunkLoaded(point)) return;
    for (const entity of ownedDisplays(location, point, SCORE_STAND_ENTITY, 2)) releaseVisual(entity);
}

export function recoverScoreStand(location: InstrumentLocation, center: Vector3, variant = 0) {
    const { dimension, pos, direction } = location;
    const candidates = ownedDisplays(location, center, SCORE_STAND_ENTITY, 2);
    const grand = location.definition === grandDefinition;
    const point = scoreStandPoint(location, center);
    const existing = candidates[0];
    if (existing) {
        reconcilePianoVisual(existing, location, center);
        if (existing.getProperty(SCORE_GRAND) !== grand) existing.setProperty(SCORE_GRAND, grand);
        if (existing.getProperty(SCORE_MOUNTED) !== true) existing.setProperty(SCORE_MOUNTED, true);
        if (existing.getProperty(SCORE_VARIANT) !== variant) existing.setProperty(SCORE_VARIANT, variant);
        for (const duplicate of candidates.slice(1)) releaseVisual(duplicate);
        return existing;
    }
    const identifier = SCORE_STAND_ENTITY as Parameters<typeof dimension.spawnEntity>[0];
    const entity = dimension.spawnEntity(identifier, point, { initialRotation: YAW[direction] });
    try {
        entity.setDynamicProperty(ANCHOR, pos);
        entity.setDynamicProperty(ANCHOR_DIMENSION, dimension.id);
        entity.setProperty(SCORE_GRAND, grand);
        entity.setProperty(SCORE_MOUNTED, true);
        entity.setProperty(SCORE_VARIANT, variant);
        return entity;
    } catch (error) {
        releaseVisual(entity);
        throw error;
    }
}

export function removePianoDisplay(entity: Entity) {
    releaseVisual(entity);
}

/** A moved display may return after an empty replacement has already spawned. */
export function removeDuplicateDisplay(entity: Entity, keep: Entity, location: InstrumentLocation, center: Vector3): boolean {
    const source = displayInventory(entity);
    if (!source) return false;
    const card = source.getItem(CARD_SLOT_INDEX);
    if (isMusicCard(card)) {
        const target = displayInventory(keep);
        if (!target) return false;
        source.setItem(CARD_SLOT_INDEX, undefined);
        try {
            if (target.getItem(CARD_SLOT_INDEX) === undefined) {
                target.setItem(CARD_SLOT_INDEX, card);
                setCardInserted(keep, true);
            } else {
                location.dimension.spawnItem(card, { ...center, y: center.y + .5 });
            }
        } catch (error) {
            source.setItem(CARD_SLOT_INDEX, card);
            throw error;
        }
    }
    removePianoDisplay(entity);
    return true;
}

export class PianoDisplay {
    private readonly release = new Map<number, number>();
    private readonly sent = new Array<number>(MASK_COUNT).fill(1);
    private readonly pendingStrikes = new Array<number>(MASK_COUNT).fill(0);
    private bindingKey?: string;
    private light = 1;
    private config: PianoSettings;
    /** 最近一次成功写入动态属性的 JSON，避免重复写。 */
    private savedSettings: string;

    private constructor(readonly entity: Entity, private readonly playbackStore: PlaybackStore) {
        this.config = readPianoSettings(entity.getDynamicProperty(SETTINGS));
        this.savedSettings = JSON.stringify(this.config);
        // Clear pressed keys and strike bits left in a persisted display.
        for (let group = 0; group < MASK_COUNT; group++) {
            entity.setProperty(`pbe:keys_${group}`, 1);
        }
        entity.setProperty("pbe:playback_light", 1);
        setCardInserted(entity, readCardFromDisplay(entity) !== undefined);
    }

    static recover(location: InstrumentLocation, point: Vector3) {
        const { dimension, pos, direction } = location;
        const yaw = YAW[direction];
        const candidates = ownedDisplays(location, point);
        const match = candidates.find(candidate => {
            const delta = (candidate.getRotation().y - yaw) % 360;
            return Math.abs(delta) <= .01;
        });
        const identifier = pianoDisplayType(location) as Parameters<typeof dimension.spawnEntity>[0];
        const entity = match ?? dimension.spawnEntity(identifier, point, { initialRotation: yaw });
        try {
            if (!match) entity.setDynamicProperty(ANCHOR, pos);
            if (displayAnchorDimension(entity) !== dimension.id) entity.setDynamicProperty(ANCHOR_DIMENSION, dimension.id);
            const playbackStore = new PlaybackStore(entity, candidates);
            if (entity.getDynamicProperty(SETTINGS) === undefined) {
                const migrated = candidates.map(candidate => candidate.getDynamicProperty(SETTINGS))
                    .find(saved => typeof saved === "string");
                if (migrated !== undefined) entity.setDynamicProperty(SETTINGS, migrated);
            }
            const display = new PianoDisplay(entity, playbackStore);
            for (const candidate of candidates) {
                if (candidate.id === entity.id) continue;
                try { removeDuplicateDisplay(candidate, entity, location, point); }
                catch (error) { reportDiagnostic("warn", "display", "清理重复显示实体失败", error); }
            }
            return display;
        } catch (error) {
            if (!match) entity.remove();
            throw error;
        }
    }

    bind(location: InstrumentLocation) {
        const key = instrumentKey(location.dimension, location.pos);
        boundDisplays.set(key, this);
        this.bindingKey = key;
    }

    get playback() { return this.playbackStore.record; }
    get settings() { return this.config; }

    updateSettings(settings: PianoSettings) {
        this.config = settings;
        // 设置表单打开时实体一定在加载区块内，直接落盘，避免卸载后再补写。
        this.flushSettings();
    }

    flushSettings() {
        const raw = JSON.stringify(this.config);
        if (raw === this.savedSettings || !this.entity.isValid) return;
        try {
            this.entity.setDynamicProperty(SETTINGS, raw);
            this.savedSettings = raw;
        } catch (error) {
            reportDiagnostic("warn", "display", "保存钢琴设置失败", error, {
                entity: this.entity.id,
            });
        }
    }

    checkpoint(record: PlaybackRecord) {
        this.playbackStore.checkpoint(record, system.currentTick);
    }

    strike(midi: number, seconds: number) {
        const index = midi - LOWEST_KEY;
        if (!Number.isInteger(index) || index < 0 || index >= KEY_COUNT) return;
        const hold = Math.max(3, Math.min(120, Math.ceil((Number.isFinite(seconds) ? seconds : 0) * 20)));
        this.release.set(index, Math.max(this.release.get(index) ?? 0, system.currentTick + hold));
        this.pendingStrikes[Math.floor(index / KEYS_PER_MASK)] |= 1 << (index % KEYS_PER_MASK);
    }

    isKeyDown(midi: number) {
        const index = midi - LOWEST_KEY;
        const group = Math.floor(index / KEYS_PER_MASK);
        return ((this.sent[group] - 1) & (1 << (index % KEYS_PER_MASK))) !== 0;
    }

    setLight(playing: boolean) {
        const value = playing ? 2 : 1;
        if (this.light === value || !this.entity.isValid) return;
        this.entity.setProperty("pbe:playback_light", value);
        this.light = value;
    }

    tick(tick: number) {
        if (!this.release.size && this.sent.every(mask => ((mask - 1) & DOWN_MASK) === 0)) return false;
        const down = new Array<number>(MASK_COUNT).fill(0);
        for (const [key, until] of this.release) {
            if (until <= tick) this.release.delete(key);
            else down[Math.floor(key / KEYS_PER_MASK)] |= 1 << (key % KEYS_PER_MASK);
        }
        for (let group = 0; group < MASK_COUNT; group++) {
            // The upper bits toggle once per key strike batch. The lower bits hold the key state.
            const strikes = (this.sent[group] - 1) >> STRIKE_SHIFT;
            const nextStrikes = strikes ^ (this.pendingStrikes[group] & down[group]);
            const mask = 1 + ((nextStrikes << STRIKE_SHIFT) | down[group]);
            if (this.sent[group] !== mask) {
                this.entity.setProperty(`pbe:keys_${group}`, mask);
                this.sent[group] = mask;
            }
            this.pendingStrikes[group] = 0;
        }
        return this.release.size > 0;
    }

    dispose(remove: boolean) {
        if (this.bindingKey !== undefined && boundDisplays.get(this.bindingKey) === this) boundDisplays.delete(this.bindingKey);
        if (remove) {
            removePianoDisplay(this.entity);
            return;
        }
        this.flushSettings();
        if (!this.entity.isValid) return;
        this.release.clear();
        this.pendingStrikes.fill(0);
        this.tick(system.currentTick);
        this.setLight(false);
    }
}

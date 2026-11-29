import { create } from "zustand";
import type { AmtNote } from "../amt/notes";
import type { TranscribeOutput, TranscribeProgress } from "../amt/transcribe";
import { base64ToBytes, bytesToBase64 } from "./helpers";

/**
 * 音频转录的跨页面状态。
 *
 * 工具页是路由级懒加载组件，离开页面就会卸载；转录任务却可能在后台继续。
 * 这里把结果、进度和服务器任务 id 放到模块级 store，短暂切去音乐库再回来时
 * 不会丢失；同时用 sessionStorage 记录本地结果和服务器任务，刷新页面后也能恢复。
 */

export interface TranscribeJobView {
    name?: string;
    stage: string;
    progress: number;
    message?: string;
    error?: string;
    result?: { noteCount: number; duration: number };
}

interface TranscribeStore {
    audioFile: File | null;
    songName: string;
    localOutput: TranscribeOutput | null;
    localBusy: boolean;
    localProgress: TranscribeProgress | null;
    serverJobId: string | null;
    serverJobState: TranscribeJobView | null;
    setAudioFile: (file: File | null) => void;
    setSongName: (name: string) => void;
    setLocalOutput: (output: TranscribeOutput | null) => void;
    setLocalBusy: (busy: boolean) => void;
    setLocalProgress: (progress: TranscribeProgress | null) => void;
    setServerJobId: (id: string | null) => void;
    setServerJobState: (state: TranscribeJobView | null) => void;
}

const NAME_KEY = "pianobe_studio_transcribe_name";
const OUTPUT_KEY = "pianobe_studio_transcribe_output";
const JOB_KEY = "pianobe_studio_transcribe_job";

interface PersistedOutput {
    midi: string;
    notes: AmtNote[];
    duration: number;
    backend: TranscribeOutput["backend"];
}

interface PersistedJob {
    id: string;
    state: TranscribeJobView;
}

function readStorage<T>(key: string): T | null {
    try {
        const raw = sessionStorage.getItem(key);
        return raw ? (JSON.parse(raw) as T) : null;
    } catch {
        return null;
    }
}

function writeStorage(key: string, value: unknown): void {
    try {
        sessionStorage.setItem(key, JSON.stringify(value));
    } catch {
        // 存储不可用或超出配额时，至少保留当前内存中的结果
    }
}

function loadOutput(): TranscribeOutput | null {
    const saved = readStorage<PersistedOutput>(OUTPUT_KEY);
    if (!saved || typeof saved.midi !== "string" || !Array.isArray(saved.notes))
        return null;
    try {
        return {
            midi: base64ToBytes(saved.midi),
            notes: saved.notes,
            duration: Number(saved.duration) || 0,
            backend: saved.backend ?? "wasm",
        };
    } catch {
        return null;
    }
}

function loadJob(): { id: string; state: TranscribeJobView } | null {
    const saved = readStorage<PersistedJob>(JOB_KEY);
    if (!saved || typeof saved.id !== "string" || !saved.state) return null;
    return saved;
}

const savedJob = loadJob();

export const useTranscribeStore = create<TranscribeStore>((set) => ({
    audioFile: null,
    songName: readStorage<string>(NAME_KEY) ?? "",
    localOutput: loadOutput(),
    localBusy: false,
    localProgress: null,
    serverJobId: savedJob?.id ?? null,
    serverJobState: savedJob?.state ?? null,
    setAudioFile: (audioFile) => set({ audioFile }),
    setSongName: (songName) => set({ songName }),
    setLocalOutput: (localOutput) => set({ localOutput }),
    setLocalBusy: (localBusy) => set({ localBusy }),
    setLocalProgress: (localProgress) => set({ localProgress }),
    setServerJobId: (serverJobId) => set({ serverJobId }),
    setServerJobState: (serverJobState) => set({ serverJobState }),
}));

let previous = useTranscribeStore.getState();
useTranscribeStore.subscribe((state) => {
    if (state.songName !== previous.songName) {
        writeStorage(NAME_KEY, state.songName);
    }
    if (state.localOutput !== previous.localOutput) {
        if (state.localOutput) {
            const persisted: PersistedOutput = {
                midi: bytesToBase64(state.localOutput.midi),
                notes: state.localOutput.notes,
                duration: state.localOutput.duration,
                backend: state.localOutput.backend,
            };
            writeStorage(OUTPUT_KEY, persisted);
        } else {
            try {
                sessionStorage.removeItem(OUTPUT_KEY);
            } catch {
                // ignore
            }
        }
    }
    if (
        state.serverJobId !== previous.serverJobId ||
        state.serverJobState !== previous.serverJobState
    ) {
        if (state.serverJobId && state.serverJobState) {
            writeStorage(JOB_KEY, {
                id: state.serverJobId,
                state: state.serverJobState,
            });
        } else {
            try {
                sessionStorage.removeItem(JOB_KEY);
            } catch {
                // ignore
            }
        }
    }
    previous = state;
});

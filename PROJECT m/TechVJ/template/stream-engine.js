/* On-demand browser decoder for direct audio-track switching and styled text
 * subtitles. The normal HTML media element remains in place as the video and
 * control surface; this companion only demuxes/decodes the selected audio and
 * renders subtitles over it. Server transcoding remains the final fallback.
 */

const AV_PLAYER_URL =
    "https://cdn.jsdelivr.net/npm/@libmedia/avplayer@1.3.1/dist/umd/avplayer.js";

let avPlayerPromise = null;
let audioUnlockPromise = null;

function loadAVPlayer() {
    if (window.AVPlayer) return Promise.resolve(window.AVPlayer);
    if (avPlayerPromise) return avPlayerPromise;

    avPlayerPromise = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = AV_PLAYER_URL;
        script.crossOrigin = "anonymous";
        script.referrerPolicy = "no-referrer";
        script.onload = () => {
            if (window.AVPlayer) resolve(window.AVPlayer);
            else reject(new Error("Compatibility decoder did not initialize"));
        };
        script.onerror = () => reject(new Error("Compatibility decoder failed to load"));
        document.head.appendChild(script);
    });
    return avPlayerPromise;
}

function milliseconds(value) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : 0;
}

function seconds(value) {
    return milliseconds(value) / 1000;
}

function mediaTime(media) {
    const value = Number(media && media.currentTime);
    return Number.isFinite(value) && value >= 0 ? value : 0;
}

function primeAVAudio(AVPlayer) {
    if (!AVPlayer) return false;
    try {
        if (!AVPlayer.AudioThreadReady && !audioUnlockPromise) {
            const startAudio = typeof AVPlayer.startAudioPipeline === "function"
                ? AVPlayer.startAudioPipeline(false)
                : AVPlayer.startAudioContext();
            audioUnlockPromise = startAudio.catch((error) => {
                audioUnlockPromise = null;
                console.warn("[StreamEngine] Audio context setup failed:", error);
                return false;
            });
        }
        const context = AVPlayer.audioContext;
        if (context && (context.state === "suspended" || context.state === "interrupted")) {
            void context.resume().catch(() => {});
        }
        return true;
    } catch (error) {
        console.warn("[StreamEngine] Audio context unlock failed:", error);
        return false;
    }
}

class DirectMediaSession {
    constructor(AVPlayer, media, parent) {
        this.AVPlayer = AVPlayer;
        this.media = media;
        this.parent = parent;
        this.player = null;
        this.overlay = null;
        this.streams = [];
        this.loaded = false;
        this.subtitlesEnabled = false;
        this.volume = 1;
        this.muted = false;
        this.playbackRate = 1;
        this.selectedAudioId = null;
        this.selectedSubtitleId = null;
        this.onerror = null;
        this.lastError = null;
        this.destroyed = false;
        this.queue = Promise.resolve();
        this.readyPromise = Promise.resolve(false);
        this.targetTime = mediaTime(media);
        this.seekRevision = 0;
        this.audioReady = false;
        this.audioReadyPromise = Promise.resolve(false);
        this.resolveAudioReady = null;
        this._makeOverlay();
    }

    _resetAudioReady() {
        this.audioReady = false;
        this.audioReadyPromise = new Promise((resolve) => {
            this.resolveAudioReady = resolve;
        });
    }

    _markAudioReady() {
        if (this.audioReady) return;
        this.audioReady = true;
        if (this.resolveAudioReady) this.resolveAudioReady(true);
        this.resolveAudioReady = null;
    }

    _makeOverlay() {
        const overlay = document.createElement("div");
        overlay.className = "deepstream-direct-overlay";
        Object.assign(overlay.style, {
            position: "absolute",
            inset: "0",
            zIndex: "24",
            overflow: "hidden",
            pointerEvents: "none",
            background: "transparent",
        });

        const style = document.createElement("style");
        style.textContent = `
            .deepstream-direct-overlay > canvas,
            .deepstream-direct-overlay > video,
            .deepstream-direct-overlay canvas,
            .deepstream-direct-overlay video {
                position: absolute !important;
                inset: 0 !important;
                width: 100% !important;
                height: 100% !important;
                opacity: 0 !important;
                pointer-events: none !important;
            }
            .deepstream-direct-overlay .ASS-box,
            .deepstream-direct-overlay svg {
                pointer-events: none !important;
            }
        `;
        overlay.appendChild(style);
        this.parent.appendChild(overlay);
        this.overlay = overlay;
    }

    _status() {
        if (!this.player) return 0;
        return typeof this.player.getStatus === "function"
            ? this.player.getStatus()
            : (this.player.status || 0);
    }

    _run(operation) {
        const invoke = () => operation();
        const next = this.queue.then(invoke, invoke);
        this.queue = next.then(() => undefined, () => undefined);
        return next;
    }

    async _settle() {
        for (let attempt = 0; attempt < 120; attempt += 1) {
            if (![1, 2, 3, 9, 10].includes(this._status())) return;
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
    }

    _streamType(stream) {
        const exposed = stream && this.streams.find(
            (candidate) => Number(candidate.id) === Number(stream.id),
        );
        const raw = (exposed || stream) && (
            (exposed || stream).mediaType
            ?? ((exposed || stream).codecparProxy && (exposed || stream).codecparProxy.codecType)
        );
        const internalRaw = stream && (
            stream.mediaType
            ?? (stream.codecpar && stream.codecpar.codecType)
            ?? (stream.codecparProxy && stream.codecparProxy.codecType)
        );
        const value = raw ?? internalRaw;
        if (value === 0 || String(value).toLowerCase().includes("video")) return 0;
        if (value === 1 || String(value).toLowerCase().includes("audio")) return 1;
        if (value === 3 || String(value).toLowerCase().includes("subtitle")) return 3;
        return Number(value);
    }

    _findBestStream(streams, mediaType) {
        const candidates = (streams || []).filter(
            (stream) => this._streamType(stream) === Number(mediaType),
        );
        if (!candidates.length) return undefined;

        const wanted = Number(mediaType) === 1
            ? this.selectedAudioId
            : (Number(mediaType) === 3 ? this.selectedSubtitleId : null);
        if (wanted !== null) {
            const selected = candidates.find((stream) => Number(stream.id) === Number(wanted));
            if (selected) return selected;
        }
        return candidates.find((stream) => {
            const exposed = this.streams.find(
                (candidate) => Number(candidate.id) === Number(stream.id),
            );
            return Boolean(Number((exposed || stream).disposition) & 1);
        }) || candidates[0];
    }

    _report(error) {
        if (this.destroyed) return;
        const normalized = error instanceof Error
            ? error
            : new Error(String(error || "Compatibility decoder error"));
        this.lastError = normalized;
        if (typeof this.onerror === "function") this.onerror(normalized);
    }

    primeAudio() {
        return this.unlockAudio();
    }

    unlockAudio() {
        return primeAVAudio(this.AVPlayer);
    }

    load(source) {
        this.readyPromise = this._run(async () => {
            try {
                this.lastError = null;
                if (this.player) {
                    try { await this.player.destroy(); } catch (_) {}
                }
                if (this.destroyed) return false;

                this._resetAudioReady();

                const player = new this.AVPlayer({
                    container: this.overlay,
                    enableHardware: true,
                    enableWebCodecs: true,
                    enableWorker: false,
                    enableAudioWorklet: true,
                    preLoadTime: 4,
                    checkUseMSE: () => false,
                    findBestStream: (streams, mediaType) => (
                        this._findBestStream(streams, mediaType)
                    ),
                });
                this.player = player;
                player.on("error", (error) => this._report(error));
                player.on("firstAudioRendered", () => this._markAudioReady());
                await player.load(source);
                if (this.lastError) throw this.lastError;
                if (this.destroyed) return false;

                this.streams = typeof player.getStreams === "function"
                    ? player.getStreams() || []
                    : [];
                player.setVolume(this.muted ? 0 : this.volume);
                player.setPlaybackRate(this.playbackRate);
                this.loaded = true;
                return true;
            } catch (error) {
                this.loaded = false;
                this._report(error);
                return false;
            }
        });
        return this.readyPromise;
    }

    whenReady() {
        return this.readyPromise;
    }

    getDirectStreams() {
        return this.streams.slice();
    }

    get currentTime() {
        if (!this.player) return 0;
        if ([3, 4, 9, 10].includes(this._status()) && this.targetTime > 0) {
            return this.targetTime;
        }
        return seconds(this.player.currentTime);
    }

    async _seek(time) {
        if (!this.player || !this.loaded) return;
        const target = Math.max(0, Number(time || 0));
        this.targetTime = target;
        const value = Math.round(target * 1000);
        try {
            await this.player.seek(BigInt(value));
        } catch (_) {
            await this.player.seek(value);
        }
    }

    seek(time) {
        const target = Math.max(0, Number(time || 0));
        this.targetTime = target;
        const revision = ++this.seekRevision;
        return this._run(async () => {
            if (revision !== this.seekRevision) return;
            await this._settle();
            await this._seek(this.targetTime);
        });
    }

    async _waitForAudible(timeout = 7000) {
        if (!this.player || !this.player.hasAudio || !this.player.hasAudio()) return true;
        if (this.audioReady) return true;
        const ready = await Promise.race([
            this.audioReadyPromise,
            new Promise((resolve) => setTimeout(() => resolve(false), timeout)),
        ]);
        if (!ready) throw new Error("Decoded audio did not start");
        return true;
    }

    play(time = mediaTime(this.media)) {
        if (Number.isFinite(Number(time))) this.targetTime = Math.max(0, Number(time));
        return this._run(async () => {
            if (!this.player || !this.loaded) return;
            await this._settle();

            let status = this._status();
            if (status === 4 && this.targetTime > 0.05) {
                await this._seek(this.targetTime);
                await this._settle();
                status = this._status();
            }

            if (![5, 6].includes(status)) {
                await this.player.play({
                    audio: true,
                    video: false,
                    subtitle: this.subtitlesEnabled,
                    audioMasterForce: true,
                });
            }
            try {
                if (typeof this.player.resume === "function") await this.player.resume();
            } catch (_) {}
            if (this.selectedAudioId !== null) {
                const selected = typeof this.player.getSelectedAudioStreamId === "function"
                    ? this.player.getSelectedAudioStreamId()
                    : -1;
                if (Number(selected) !== Number(this.selectedAudioId)) {
                    await this.player.selectAudio(Number(this.selectedAudioId));
                }
                const applied = this.player.getSelectedAudioStreamId();
                if (Number(applied) !== Number(this.selectedAudioId)) {
                    throw new Error("Selected audio stream could not be activated");
                }
            }
            if (this.subtitlesEnabled && this.selectedSubtitleId !== null) {
                const selected = typeof this.player.getSelectedSubtitleStreamId === "function"
                    ? this.player.getSelectedSubtitleStreamId()
                    : -1;
                if (Number(selected) !== Number(this.selectedSubtitleId)) {
                    await this.player.selectSubtitle(Number(this.selectedSubtitleId));
                }
                const applied = this.player.getSelectedSubtitleStreamId();
                if (Number(applied) !== Number(this.selectedSubtitleId)) {
                    throw new Error("Selected subtitle stream could not be activated");
                }
            }
            this.player.setSubtitleEnable(this.subtitlesEnabled);

            const current = seconds(this.player.currentTime);
            if (Math.abs(current - this.targetTime) > 0.75) {
                await this._seek(this.targetTime);
            }
            if (typeof this.player.isSuspended === "function" && this.player.isSuspended()) {
                throw new Error("Browser blocked decoded audio; user activation is required");
            }
            await this._waitForAudible();
        });
    }

    pause() {
        return this._run(async () => {
            if (!this.player || !this.loaded) return;
            await this._settle();
            if ([5, 6].includes(this._status())) await this.player.pause();
        });
    }

    selectAudio(id, time = mediaTime(this.media)) {
        this.selectedAudioId = Number(id);
        this.targetTime = Math.max(0, Number(time || 0));
        return this._run(async () => {
            if (!this.player || !this.loaded) {
                throw new Error("Compatibility decoder is not ready");
            }
            await this._settle();
            if (this._status() === 4) return;

            await this.player.selectAudio(Number(id));
            await this._settle();
            if (typeof this.player.getSelectedAudioStreamId === "function"
                && Number(this.player.getSelectedAudioStreamId()) !== Number(id)) {
                throw new Error("Selected audio stream could not be activated");
            }
            if (Math.abs(seconds(this.player.currentTime) - this.targetTime) > 0.75) {
                await this._seek(this.targetTime);
            }
        });
    }

    selectSubtitle(id, time = mediaTime(this.media)) {
        this.targetTime = Math.max(0, Number(time || 0));
        return this._run(async () => {
            if (!this.player || !this.loaded) {
                throw new Error("Compatibility decoder is not ready");
            }
            await this._settle();
            if (id === null || Number(id) < 0) {
                this.subtitlesEnabled = false;
                this.selectedSubtitleId = null;
                this.player.setSubtitleEnable(false);
                return;
            }
            this.subtitlesEnabled = true;
            this.selectedSubtitleId = Number(id);
            if (this._status() === 4) return;

            const selected = typeof this.player.getSelectedSubtitleStreamId === "function"
                ? this.player.getSelectedSubtitleStreamId()
                : -1;
            if (Number(selected) !== Number(id)) {
                await this.player.selectSubtitle(Number(id));
            }
            if (this._status() !== 4
                && typeof this.player.getSelectedSubtitleStreamId === "function"
                && Number(this.player.getSelectedSubtitleStreamId()) !== Number(id)) {
                throw new Error("Selected subtitle stream could not be activated");
            }
            this.player.setSubtitleEnable(true);
            if (Math.abs(seconds(this.player.currentTime) - this.targetTime) > 0.75) {
                await this._seek(this.targetTime);
            }
        });
    }

    async loadExternalSubtitle(file, title) {
        const ready = await this.whenReady();
        if (!ready || !this.player) throw new Error("Compatibility decoder is not ready");
        const id = await this.player.loadExternalSubtitle({
            source: file,
            title: title || (file && file.name) || "Subtitle",
        });
        this.streams = this.player.getStreams() || [];
        return id;
    }

    setSubtitleDelaySeconds(value) {
        if (!this.player || typeof this.player.setSubtitleDelay !== "function") return;
        this.player.setSubtitleDelay(Math.round(Number(value || 0) * 1000));
    }

    setVolume(volume, muted) {
        this.volume = Math.max(0, Math.min(1, Number(volume)));
        this.muted = Boolean(muted);
        if (this.player) this.player.setVolume(this.muted ? 0 : this.volume);
    }

    setPlaybackRate(rate) {
        this.playbackRate = Number(rate) || 1;
        if (this.player) this.player.setPlaybackRate(this.playbackRate);
    }

    async destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        const player = this.player;
        this.player = null;
        this.loaded = false;
        if (this.resolveAudioReady) this.resolveAudioReady(false);
        this.resolveAudioReady = null;
        if (player) {
            try { await player.destroy(); } catch (_) {}
        }
        if (this.overlay) this.overlay.remove();
        this.overlay = null;
        this.streams = [];
    }
}

window.DeepStreamDirectMediaReady = loadAVPlayer().then(() => true).catch(() => false);
window.warmDeepStreamDirectMedia = () => window.DeepStreamDirectMediaReady;
window.unlockDeepStreamDirectAudio = () => {
    if (window.AVPlayer) return primeAVAudio(window.AVPlayer);
    void loadAVPlayer();
    return false;
};
document.addEventListener("pointerdown", (event) => {
    const target = event.target && event.target.closest
        ? event.target.closest('[data-plyr="play"], .plyr__audio-btn, .plyr__audio-option')
        : null;
    if (target) window.unlockDeepStreamDirectAudio();
}, true);
window.createDeepStreamDirectMediaSession = async (media, parent) => {
    const AVPlayer = await loadAVPlayer();
    return new DirectMediaSession(AVPlayer, media, parent);
};

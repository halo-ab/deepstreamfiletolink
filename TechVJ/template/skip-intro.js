/* Skip Intro / Recap / Credits / Chapters overlay for DeepStream Plyr streams. */
(function () {
    'use strict';

    if (window.__deepstreamSkipIntroLoaded) return;
    window.__deepstreamSkipIntroLoaded = true;

    const STORAGE_AUTO_INTRO = 'ds_auto_skip_intro';
    const STORAGE_AUTO_CREDITS = 'ds_auto_skip_credits';

    let state = {
        key: '',
        loaded: false,
        segments: [],
        chapters: [],
        activeSeg: null,
        skippedKeys: new Set(),
        toastTimer: null,
        lastSeekAt: 0,
        pendingSeek: null,
        popoverOpen: false,
        boundMedia: null,
    };

    function getBoolPref(key, fallback) {
        try {
            const v = localStorage.getItem(key);
            if (v === null) return fallback;
            return v === '1' || v === 'true';
        } catch (_) {
            return fallback;
        }
    }

    function setBoolPref(key, val) {
        try { localStorage.setItem(key, val ? '1' : '0'); } catch (_) {}
    }

    function injectStyles() {
        if (document.getElementById('ds-skip-styles')) return;
        const css = `
            .ds-skip-btn {
                position: absolute;
                right: 18px;
                bottom: 74px;
                z-index: 36;
                display: inline-flex;
                align-items: center;
                gap: 8px;
                padding: 9px 16px;
                border-radius: 999px;
                border: 1px solid rgba(56, 189, 248, 0.35);
                background: rgba(13, 19, 31, 0.88);
                backdrop-filter: blur(10px);
                -webkit-backdrop-filter: blur(10px);
                color: #fff;
                font-family: inherit;
                font-size: 13px;
                font-weight: 600;
                cursor: pointer;
                box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
                transition: transform 0.16s ease, background 0.16s ease, border-color 0.16s ease;
            }
            .ds-skip-btn[hidden] { display: none !important; }
            .ds-skip-btn:hover { background: #0ea5e9; border-color: #fff; transform: translateY(-1px); }
            .ds-skip-btn .skip-kbd {
                font-size: 10px;
                opacity: 0.78;
                padding: 1px 5px;
                border-radius: 4px;
                background: rgba(255, 255, 255, 0.14);
            }
            .ds-skip-toast {
                position: absolute;
                top: 16px;
                right: 16px;
                z-index: 36;
                padding: 7px 13px;
                border-radius: 8px;
                background: rgba(13, 19, 31, 0.9);
                border: 1px solid rgba(56, 189, 248, 0.25);
                color: #f1f5f9;
                font-size: 12px;
                font-weight: 500;
                pointer-events: none;
                opacity: 0;
                transform: translateY(-4px);
                transition: opacity 0.2s ease, transform 0.2s ease;
            }
            .ds-skip-toast.show { opacity: 1; transform: translateY(0); }
            .plyr__skip-menu-wrap { position: relative; display: inline-flex; align-items: center; }
            .plyr__skip-menu-btn {
                background: transparent;
                border: 0;
                border-radius: 4px;
                color: #dbdbdb;
                cursor: pointer;
                padding: 6px;
                width: 32px;
                height: 32px;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                transition: background 0.2s ease, color 0.2s ease;
            }
            .plyr__skip-menu-btn:hover, .plyr__skip-menu-btn.is-active {
                background: rgba(255, 255, 255, 0.12);
                color: #38bdf8;
            }
            .plyr__skip-menu-btn svg { width: 17px; height: 17px; fill: currentColor; }
            .plyr__skip-popover {
                position: absolute;
                bottom: 44px;
                right: 0;
                width: 245px;
                max-height: 300px;
                overflow-y: auto;
                background: rgba(13, 19, 31, 0.96);
                backdrop-filter: blur(12px);
                border: 1px solid rgba(56, 189, 248, 0.18);
                border-radius: 10px;
                box-shadow: 0 12px 32px rgba(0, 0, 0, 0.6);
                padding: 8px 0;
                z-index: 40;
                display: none;
                text-align: left;
            }
            .plyr__skip-popover.show { display: block; }
            .skip-pop-hdr {
                padding: 6px 12px;
                font-size: 11px;
                font-weight: 700;
                text-transform: uppercase;
                letter-spacing: 0.06em;
                color: #94a3b8;
                border-bottom: 1px solid rgba(255, 255, 255, 0.06);
            }
            .skip-toggle-row {
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 8px 12px;
                font-size: 12px;
                color: #e2e8f0;
                cursor: pointer;
                gap: 8px;
            }
            .skip-toggle-row:hover { background: rgba(255, 255, 255, 0.05); }
            .skip-toggle-row input { accent-color: #0ea5e9; cursor: pointer; }
            .skip-chap-btn {
                display: flex;
                justify-content: space-between;
                align-items: center;
                width: 100%;
                padding: 7px 12px;
                background: transparent;
                border: 0;
                color: #cbd5e1;
                font-family: inherit;
                font-size: 12px;
                text-align: left;
                cursor: pointer;
                gap: 8px;
            }
            .skip-chap-btn:hover { background: rgba(255, 255, 255, 0.06); color: #fff; }
            .skip-chap-btn.current { color: #38bdf8; font-weight: 600; }
            .skip-chap-time { font-size: 11px; color: #64748b; flex-shrink: 0; }
            .skip-pop-note { padding: 7px 12px; font-size: 11px; color: #94a3b8; line-height: 1.4; }
            .ds-seek-markers { position: absolute; inset: 0; pointer-events: none; z-index: 1; }
            .ds-seek-band { position: absolute; top: 50%; height: 4px; transform: translateY(-50%); border-radius: 3px; opacity: 0.85; }
            .ds-seek-band.type-intro   { background: #38bdf8; }
            .ds-seek-band.type-recap   { background: #f59e0b; }
            .ds-seek-band.type-credits { background: #a855f7; }
            .ds-seek-band.type-preview { background: #22c55e; }
        `;
        const style = document.createElement('style');
        style.id = 'ds-skip-styles';
        style.textContent = css;
        document.head.appendChild(style);
    }

    function fmtTime(sec) {
        sec = Math.max(0, Math.floor(sec || 0));
        const h = Math.floor(sec / 3600);
        const m = Math.floor((sec % 3600) / 60);
        const s = sec % 60;
        const pad = (n) => (n < 10 ? '0' + n : '' + n);
        return h > 0 ? h + ':' + pad(m) + ':' + pad(s) : m + ':' + pad(s);
    }

    function escapeHtml(s) {
        return String(s || '')
            .replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function getActiveMedia() {
        try {
            if (typeof player !== 'undefined' && player && (player.media || player.video)) {
                return player.media || player.video;
            }
        } catch (_) {}
        return document.querySelector('.plyr video, .plyr audio, video.player, audio.player');
    }

    function ensureOverlayElements() {
        const media = getActiveMedia();
        const plyrRoot = media && media.closest ? media.closest('.plyr') : document.querySelector('.plyr');
        if (!plyrRoot) return {};

        let skipBtn = document.getElementById('ds-skip-btn');
        if (!skipBtn) {
            skipBtn = document.createElement('button');
            skipBtn.id = 'ds-skip-btn';
            skipBtn.type = 'button';
            skipBtn.className = 'ds-skip-btn';
            skipBtn.hidden = true;
            skipBtn.addEventListener('click', function () { triggerSkip(state.activeSeg, false); });
            plyrRoot.appendChild(skipBtn);
        } else if (skipBtn.parentNode !== plyrRoot) {
            plyrRoot.appendChild(skipBtn);
        }

        let toast = document.getElementById('ds-skip-toast');
        if (!toast) {
            toast = document.createElement('div');
            toast.id = 'ds-skip-toast';
            toast.className = 'ds-skip-toast';
            plyrRoot.appendChild(toast);
        } else if (toast.parentNode !== plyrRoot) {
            plyrRoot.appendChild(toast);
        }

        ensureControlsWidget(plyrRoot);
        renderSeekMarkers(plyrRoot, media);
        return { plyrRoot, skipBtn, toast, media };
    }

    function ensureControlsWidget(plyrRoot) {
        const controls = plyrRoot.querySelector('.plyr__controls');
        if (!controls) return;
        let wrap = controls.querySelector('.plyr__skip-menu-wrap');
        if (wrap) {
            populatePopover(wrap.querySelector('.plyr__skip-popover'), wrap.querySelector('.plyr__skip-menu-btn'));
            return;
        }
        wrap = document.createElement('div');
        wrap.className = 'plyr__skip-menu-wrap plyr__control';
        wrap.innerHTML =
            '<button type="button" class="plyr__skip-menu-btn" title="Skip Intro & Chapters" aria-label="Skip Intro and Chapters">' +
            '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 18l8.5-6L4 6v12zm9-12v12l8.5-6L13 6z"/></svg>' +
            '</button><div class="plyr__skip-popover" role="menu"></div>';

        const btn = wrap.querySelector('.plyr__skip-menu-btn');
        const pop = wrap.querySelector('.plyr__skip-popover');
        wrap.addEventListener('click', e => e.stopPropagation());
        pop.addEventListener('click', e => e.stopPropagation());
        btn.addEventListener('click', e => {
            e.stopPropagation();
            state.popoverOpen = !state.popoverOpen;
            pop.classList.toggle('show', state.popoverOpen);
            updateSkipButtonActiveState(btn);
            if (state.popoverOpen) populatePopover(pop, btn);
        });
        document.addEventListener('click', e => {
            if (!wrap.contains(e.target) && state.popoverOpen) {
                state.popoverOpen = false;
                pop.classList.remove('show');
                updateSkipButtonActiveState(btn);
            }
        });

        const settingsEl = controls.querySelector('[data-plyr="settings"], .plyr__menu, [data-plyr="fullscreen"]');
        if (settingsEl && settingsEl.parentNode === controls) controls.insertBefore(wrap, settingsEl);
        else controls.appendChild(wrap);
        populatePopover(pop, btn);
    }

    function updateSkipButtonActiveState(btn) {
        if (!btn) return;
        btn.classList.toggle('is-active', getBoolPref(STORAGE_AUTO_INTRO, false) || getBoolPref(STORAGE_AUTO_CREDITS, false) || state.popoverOpen);
    }

    function populatePopover(pop, btn) {
        if (!pop) return;
        const autoIntro = getBoolPref(STORAGE_AUTO_INTRO, false);
        const autoCredits = getBoolPref(STORAGE_AUTO_CREDITS, false);
        updateSkipButtonActiveState(btn);

        let html = '<div class="skip-pop-hdr">Skip Settings</div>';
        html += '<label class="skip-toggle-row"><span>Auto-Skip Intro / Recap</span><input type="checkbox" data-pref="intro" ' + (autoIntro ? 'checked' : '') + '></label>';
        html += '<label class="skip-toggle-row"><span>Auto-Skip Credits / Outro</span><input type="checkbox" data-pref="credits" ' + (autoCredits ? 'checked' : '') + '></label>';

        if (state.segments.length) {
            html += '<div class="skip-pop-hdr">Detected Segments</div>';
            state.segments.forEach((seg, idx) => {
                html += '<button type="button" class="skip-chap-btn" data-seg-idx="' + idx + '"><span>' + escapeHtml(seg.label || seg.type) + '</span><span class="skip-chap-time">' + fmtTime(seg.start) + '–' + fmtTime(seg.end) + '</span></button>';
            });
        } else {
            html += '<div class="skip-pop-hdr">Quick Skip</div>';
            html += state.loaded
                ? '<div class="skip-pop-note">No embedded intro/credits markers found.</div>'
                : '<div class="skip-pop-note">Checking chapters &amp; markers…</div>';
            html += '<button type="button" class="skip-chap-btn" data-jump-delta="85"><span>Jump Forward (Intro Skip)</span><span class="skip-chap-time">+1:25</span></button>';
        }

        if (state.chapters.length) {
            html += '<div class="skip-pop-hdr">Chapters</div>';
            const media = getActiveMedia();
            const cur = media ? Number(media.currentTime || 0) : 0;
            state.chapters.forEach(ch => {
                const isCur = cur >= ch.start && cur < ch.end;
                html += '<button type="button" class="skip-chap-btn' + (isCur ? ' current' : '') + '" data-seek="' + ch.start + '"><span>' + escapeHtml(ch.title) + '</span><span class="skip-chap-time">' + fmtTime(ch.start) + '</span></button>';
            });
        }

        pop.innerHTML = html;
        pop.querySelectorAll('input[data-pref]').forEach(inp => {
            inp.addEventListener('change', e => {
                e.stopPropagation();
                const pref = inp.dataset.pref;
                setBoolPref(pref === 'intro' ? STORAGE_AUTO_INTRO : STORAGE_AUTO_CREDITS, inp.checked);
                updateSkipButtonActiveState(btn);
                showToast((inp.checked ? 'Enabled ' : 'Disabled ') + (pref === 'intro' ? 'Auto-Skip Intro' : 'Auto-Skip Credits'));
                if (inp.checked) { state.lastSeekAt = 0; onTimeUpdate(); }
            });
        });
        pop.querySelectorAll('button[data-seek]').forEach(b => {
            b.addEventListener('click', () => {
                seekMediaTo(Number(b.dataset.seek));
                state.popoverOpen = false; pop.classList.remove('show'); updateSkipButtonActiveState(btn);
            });
        });
        pop.querySelectorAll('button[data-seg-idx]').forEach(b => {
            b.addEventListener('click', () => {
                const seg = state.segments[Number(b.dataset.segIdx)];
                if (seg) triggerSkip(seg, false);
                state.popoverOpen = false; pop.classList.remove('show'); updateSkipButtonActiveState(btn);
            });
        });
        pop.querySelectorAll('button[data-jump-delta]').forEach(b => {
            b.addEventListener('click', () => {
                const delta = Number(b.dataset.jumpDelta || 85);
                const media = getActiveMedia();
                const cur = media ? Number(media.currentTime || 0) : 0;
                const dur = media && Number.isFinite(media.duration) && media.duration > 0 ? media.duration : Infinity;
                seekMediaTo(Math.min(cur + delta, Math.max(0, dur - 1)));
                showToast('Skipped +' + delta + 's');
                state.popoverOpen = false; pop.classList.remove('show'); updateSkipButtonActiveState(btn);
            });
        });
    }

    function renderSeekMarkers(plyrRoot, media) {
        if (!plyrRoot || !media) return;
        const progress = plyrRoot.querySelector('.plyr__progress');
        if (!progress) return;
        let container = progress.querySelector('.ds-seek-markers');
        if (!container) {
            container = document.createElement('div');
            container.className = 'ds-seek-markers';
            progress.appendChild(container);
        }
        const dur = Number(media.duration || 0);
        if (!Number.isFinite(dur) || dur <= 0 || !state.segments.length) {
            container.innerHTML = '';
            return;
        }
        container.innerHTML = state.segments.map(seg => {
            const leftPct = Math.max(0, Math.min(100, (seg.start / dur) * 100));
            const widthPct = Math.max(0.5, Math.min(100 - leftPct, ((seg.end - seg.start) / dur) * 100));
            return '<span class="ds-seek-band type-' + escapeHtml(seg.type) + '" style="left:' + leftPct.toFixed(2) + '%;width:' + widthPct.toFixed(2) + '%"></span>';
        }).join('');
    }

    function showToast(text) {
        const toast = document.getElementById('ds-skip-toast');
        if (!toast) return;
        toast.textContent = text;
        toast.classList.add('show');
        clearTimeout(state.toastTimer);
        state.toastTimer = setTimeout(() => toast.classList.remove('show'), 2000);
    }

    function seekMediaTo(targetSec) {
        const media = getActiveMedia();
        if (!media) return;
        state.lastSeekAt = Date.now();
        if (Number(media.readyState || 0) < 1) { state.pendingSeek = targetSec; return; }
        state.pendingSeek = null;
        try {
            if (typeof player !== 'undefined' && player && 'currentTime' in player) player.currentTime = targetSec;
            else media.currentTime = targetSec;
        } catch (_) { try { media.currentTime = targetSec; } catch (_e) {} }
    }

    function triggerSkip(seg, isAuto) {
        if (!seg) return;
        state.skippedKeys.add(seg.type + ':' + seg.start);
        const target = Number(seg.skip_to || seg.end || 0);
        if (target > 0) {
            seekMediaTo(target);
            showToast((isAuto ? 'Auto-skipped ' : 'Skipped ') + (seg.label || seg.type).replace(/^Skip\s+/i, ''));
            const skipBtn = document.getElementById('ds-skip-btn');
            if (skipBtn) skipBtn.hidden = true;
            state.activeSeg = null;
        }
    }

    function onTimeUpdate() {
        const media = getActiveMedia();
        if (!media) return;
        const t = Number(media.currentTime || 0);
        if (!Number.isFinite(t)) return;
        let active = null;
        for (let i = 0; i < state.segments.length; i++) {
            const seg = state.segments[i];
            if (t >= seg.start && t < seg.end - 1.2) { active = seg; break; }
        }
        state.activeSeg = active;
        const skipBtn = document.getElementById('ds-skip-btn');
        if (!skipBtn) return;
        if (!active) { skipBtn.hidden = true; return; }

        const segId = active.type + ':' + active.start;
        const shouldAuto =
            ((active.type === 'intro' || active.type === 'recap') && getBoolPref(STORAGE_AUTO_INTRO, false)) ||
            ((active.type === 'credits' || active.type === 'preview') && getBoolPref(STORAGE_AUTO_CREDITS, false));

        if (shouldAuto && !state.skippedKeys.has(segId) && Date.now() - state.lastSeekAt > 1500) {
            triggerSkip(active, true);
            return;
        }
        skipBtn.innerHTML = '<span>▶| ' + escapeHtml(active.label || 'Skip Intro') + '</span><span class="skip-kbd">S</span>';
        skipBtn.hidden = false;
    }

    function bindMedia(media) {
        if (!media || state.boundMedia === media) return;
        state.boundMedia = media;
        media.addEventListener('timeupdate', onTimeUpdate);
        media.addEventListener('playing', onTimeUpdate);
        media.addEventListener('seeked', onTimeUpdate);
        media.addEventListener('loadedmetadata', () => {
            const { plyrRoot } = ensureOverlayElements();
            renderSeekMarkers(plyrRoot, media);
            if (state.pendingSeek !== null) { const t = state.pendingSeek; state.pendingSeek = null; seekMediaTo(t); }
            onTimeUpdate();
        });
        media.addEventListener('durationchange', () => {
            renderSeekMarkers(media.closest ? media.closest('.plyr') : document.querySelector('.plyr'), media);
        });
    }

    function fetchSegmentsForCurrent() {
        if (typeof STREAM_URL !== 'string' || !STREAM_URL) return;
        let msgId = '', reqHash = '';
        try {
            const u = new URL(streamUrl, window.location.origin);
            const seg = u.pathname.split('/').filter(Boolean)[0] || '';
            const m = seg.match(/^([a-zA-Z0-9_-]{6})(\d+)$/);
            if (m) {
                reqHash = m[1];
                msgId = m[2];
            } else {
                msgId = seg;
                reqHash = u.searchParams.get('hash') || '';
            }
        } catch (_) { return; }
        if (!msgId) return;

        const key = msgId + ':' + reqHash;
        if (key === state.key) return;
        state.key = key;
        const apiUrl = new URL('/api/skip/' + encodeURIComponent(msgId), window.location.origin);
        if (reqHash) apiUrl.searchParams.set('hash', reqHash);

        fetch(apiUrl.toString())
            .then(r => r.ok ? r.json() : null)
            .then(data => {
                if (state.key !== key) return;
                state.loaded = true;
                if (data) {
                    state.segments = Array.isArray(data.segments) ? data.segments : [];
                    state.chapters = Array.isArray(data.chapters) ? data.chapters : [];
                }
                const { plyrRoot, media } = ensureOverlayElements();
                renderSeekMarkers(plyrRoot, media);
                onTimeUpdate();
            })
            .catch(() => { state.loaded = true; ensureOverlayElements(); });
    }

    function init() {
        injectStyles();
        const trySetup = (retries) => {
            const media = getActiveMedia();
            const plyrRoot = media && media.closest ? media.closest('.plyr') : document.querySelector('.plyr');
            if (!media || !plyrRoot) {
                if (retries > 0) setTimeout(() => trySetup(retries - 1), 250);
                return;
            }
            ensureOverlayElements();
            bindMedia(media);
            fetchSegmentsForCurrent();
        };
        trySetup(40);
        document.addEventListener('deepstream-player-ready', event => {
            const detail = (event && event.detail) || {};
            const media = detail.media || (detail.player && detail.player.media) || getActiveMedia();
            ensureOverlayElements();
            if (media) bindMedia(media);
            onTimeUpdate();
        });
        document.addEventListener('keydown', e => {
            if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable)) return;
            if ((e.key === 's' || e.key === 'S') && !e.ctrlKey && !e.metaKey && !e.altKey && state.activeSeg) {
                e.preventDefault();
                triggerSkip(state.activeSeg, false);
            }
        });
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();

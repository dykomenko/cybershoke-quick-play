// ==UserScript==
// @name         CYBERSHOKE — Быстрая игра с запасом мест
// @namespace    https://github.com/dykomenko/cybershoke-quick-play
// @version      1.0.0
// @description  Настраиваемый запас мест и средний FACEIT для быстрой игры на серверах CS2.
// @match        https://cybershoke.net/*
// @noframes
// @run-at       document-idle
// @grant        unsafeWindow
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @homepageURL  https://github.com/dykomenko/cybershoke-quick-play
// @updateURL    https://raw.githubusercontent.com/dykomenko/cybershoke-quick-play/main/cybershoke-quick-play.user.js
// @downloadURL  https://raw.githubusercontent.com/dykomenko/cybershoke-quick-play/main/cybershoke-quick-play.user.js
// ==/UserScript==

(() => {
    'use strict';

    const site = unsafeWindow;
    const doc = site.document;
    const defaults = { slots: 2, filterFaceit: false, minFaceit: 1, maxFaceit: 10 };
    const messages = {
        ru: {
            settings: 'Настройки быстрой игры', slots: 'Минимум свободных мест',
            faceit: 'Фильтровать по среднему FACEIT', from: 'Уровень от', to: 'Уровень до',
            cancel: 'Отмена', save: 'Сохранить', range: 'Верхняя граница должна быть не ниже нижней.',
            loading: 'Список серверов ещё загружается. Попробуйте снова.',
            none: 'Нет серверов с указанным запасом мест и выбранными фильтрами.',
            checking: 'Проверяю свободные места…',
            changed: 'Сервер больше не подходит. Закройте окно и снова нажмите «Быстрая игра».',
            unavailable: 'Не удалось проверить свободные места. Нажмите «Зайти на сервер» ещё раз.',
        },
        en: {
            settings: 'Quick play settings', slots: 'Minimum free slots',
            faceit: 'Filter by average FACEIT level', from: 'Minimum level', to: 'Maximum level',
            cancel: 'Cancel', save: 'Save', range: 'The maximum level must be at least the minimum.',
            loading: 'The server list is still loading. Try again in a moment.',
            none: 'No servers match the slot requirement and current filters.',
            checking: 'Checking free slots…',
            changed: 'This server no longer matches. Close this window and use Quick start again.',
            unavailable: 'Could not verify free slots. Press the join button again to retry.',
        },
    };

    const recentRejections = new Map();
    let settings = { ...defaults, ...GM_getValue('settings', {}) };
    let quickModal;
    let checking = false;
    let replayingButton;
    let toast;
    let toastTimer;
    let settingsButton;
    let frame;

    const copy = () => doc.documentElement.lang === 'ru' ? messages.ru : messages.en;
    const isServerPage = () => /^(?:\/[a-z]{2})?\/cs2\/servers(?:\/|$)/i.test(site.location.pathname);
    const reactValue = (element, prefix) => {
        const key = element && Object.keys(element).find(name => name.startsWith(prefix));
        return key ? element[key] : undefined;
    };
    const reactProps = element => reactValue(element, '__reactProps$');

    function getStore(element) {
        for (let fiber = reactValue(element, '__reactFiber$'); fiber; fiber = fiber.return) {
            const store = fiber.memoizedProps?.store;
            if (typeof store?.getState === 'function' && typeof store.dispatch === 'function') return store;
        }
        return undefined;
    }

    function isQuickButton(button) {
        if (/^(?:Быстрая игра|Quick start|Quick play)$/i.test(button.textContent.trim())) return true;
        const handler = reactProps(button)?.onClick;
        if (!handler) return false;
        for (let fiber = reactValue(button, '__reactFiber$'); fiber; fiber = fiber.return) {
            if (fiber.memoizedProps?.quickstart === handler || fiber.alternate?.memoizedProps?.quickstart === handler) return true;
        }
        return false;
    }

    function isJoinButton(button) {
        const handler = reactProps(button)?.onClick;
        return typeof handler === 'function' && Function.prototype.toString.call(handler).includes('steam://rungameid/730');
    }

    function integer(value) {
        return typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))
            ? Number(value) : NaN;
    }

    function freeSlots(players, capacity) {
        const count = integer(players);
        const max = integer(capacity);
        return Number.isInteger(count) && count >= 0 && Number.isInteger(max) && max > 0
            ? Math.max(0, max - count) : NaN;
    }

    function matchesFaceit(server) {
        const level = integer(server?.faceit_avg);
        return !settings.filterFaceit || (Number.isInteger(level) && level >= settings.minFaceit && level <= settings.maxFaceit);
    }

    function readLiveServers(state) {
        const modes = state.root?.servers?.[2] ?? {};
        return new Map(Object.values(modes).flatMap(mode => Object.values(mode).flat()).map(server => [server.id, server]));
    }

    function getPing(location) {
        const measured = typeof location?.ping === 'string' ? site[location.ping] : location?.ping;
        return Math.min(...[measured, location?.pre_ping].map(Number).filter(value => value > 0));
    }

    function selectServer(list, state) {
        const live = readLiveServers(state);
        const locations = new Map((state.root?.pingsData ?? []).map(location => [location.id, location]));
        const auth = state.auth;
        const friends = [...(auth?.onlineFriends ?? []), ...(list?.premium !== 'none' ? auth?.onlinePros ?? [] : [])];
        const friendAddresses = new Set(friends.filter(friend => Number(friend.id_games) === 2).map(friend => friend.server_ip));
        const proGroups = ['PRO', 'PRO-SMALL', 'PRO-FULL', 'TALENT', 'TALENT-ADMIN'];
        const now = Date.now();
        const candidates = [];

        for (const [category, servers] of Object.entries(list?.allServers ?? {})) {
            const gate = list.badges?.elo_limiter?.category?.[category];
            const points = auth?.modePoints?.find(entry => entry.mode == list.id)?.points;
            if (gate && (!auth?.isAuth || (!proGroups.includes(auth.premium?.group) && !(Number(points) >= Number(gate.min_mode_elo))))) continue;

            for (const listed of servers) {
                const server = live.get(listed.id);
                if (!server || typeof server.ip !== 'string' || !server.ip || !(integer(server.port) > 0)) continue;
                const free = freeSlots(server.players, server.maxplayers);
                if (!(free >= settings.slots) || !matchesFaceit(server) || recentRejections.get(server.id) > now) continue;
                candidates.push({
                    server, reserve: Math.min(free, settings.slots + 1),
                    players: Number(server.players), ping: getPing(locations.get(server.location)),
                    friend: friendAddresses.has(`${server.ip}:${server.port}`),
                });
            }
        }
        return candidates.sort((a, b) => Number(b.friend) - Number(a.friend)
            || Number(b.players > 0) - Number(a.players > 0)
            || Number(b.ping <= 60) - Number(a.ping <= 60)
            || b.reserve - a.reserve || b.players - a.players || a.ping - b.ping)[0]?.server;
    }

    function openQuickModal(button) {
        const store = getStore(button);
        const props = reactProps(doc.getElementById('page-servers-servers'));
        if (!store || !props) return showStatus(copy().loading);
        const state = store.getState();
        const server = selectServer(props.children?.props, state);
        if (!server) return showStatus(copy().none);

        showStatus('');
        store.dispatch({ type: 'SET_MODAL', id: 'SERVER_MODAL', data: { ip: server.ip, port: server.port, source: 'quick play' } });
        const nextModal = store.getState().modals;
        if (nextModal?.modalId === 'SERVER_MODAL' && nextModal.data.SERVER_MODAL !== state.modals?.data.SERVER_MODAL) {
            quickModal = { store, data: nextModal.data.SERVER_MODAL, id: server.id };
        }
    }

    function isCurrentModal(selection) {
        const modal = selection?.store.getState().modals;
        return modal?.modalId === 'SERVER_MODAL' && modal.data.SERVER_MODAL === selection.data;
    }

    async function verifyAndJoin(button, selection) {
        if (checking) return;
        checking = true;
        showStatus(copy().checking);
        const { ip, port } = selection.data;
        try {
            // The server card uses this same read-only lookup to load its player count.
            const response = await site.fetch('/api/servers/data', {
                method: 'POST', credentials: 'same-origin', cache: 'no-store',
                headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ip, port }),
                signal: site.AbortSignal.timeout(3000),
            });
            if (!response.ok) throw new Error(`Server lookup returned ${response.status}`);
            const detail = (await response.json()).data?.server;
            const free = freeSlots(detail?.players, detail?.max_players);
            if (String(detail?.id) !== String(selection.id) || !Number.isFinite(free)) throw new Error('Invalid server details');
            if (!button.isConnected || !isCurrentModal(selection)) return showStatus('');

            const live = readLiveServers(selection.store.getState()).get(selection.id);
            if (free < settings.slots || !matchesFaceit(live)) {
                recentRejections.set(selection.id, Date.now() + 15000);
                setTimeout(() => {
                    if (recentRejections.get(selection.id) <= Date.now()) recentRejections.delete(selection.id);
                }, 15100);
                return showStatus(copy().changed);
            }

            showStatus('');
            replayingButton = button;
            button.click();
        } catch {
            showStatus(isCurrentModal(selection) ? copy().unavailable : '');
        } finally {
            replayingButton = null;
            checking = false;
        }
    }

    function showStatus(text) {
        clearTimeout(toastTimer);
        if (!text) return toast?.remove();
        if (!toast) {
            toast = doc.createElement('div');
            toast.id = 'cqp-status';
            toast.setAttribute('role', 'status');
        }
        if (!toast.isConnected) doc.body.append(toast);
        toast.textContent = text;
        toastTimer = setTimeout(() => toast.remove(), 6500);
    }

    function showSettings() {
        if (doc.getElementById('cqp-settings')) return;
        const t = copy();
        const dialog = doc.createElement('dialog');
        dialog.id = 'cqp-settings';
        dialog.setAttribute('aria-labelledby', 'cqp-heading');
        dialog.innerHTML = `
            <form>
                <h2 id="cqp-heading">${t.settings}</h2>
                <label>${t.slots}<input name="slots" type="number" min="1" max="64" required></label>
                <label class="cqp-toggle"><input name="filterFaceit" type="checkbox">${t.faceit}</label>
                <div class="cqp-range">
                    <label>${t.from}<input name="minFaceit" type="number" min="1" max="10" required></label>
                    <label>${t.to}<input name="maxFaceit" type="number" min="1" max="10" required></label>
                </div>
                <div class="cqp-actions"><button type="button">${t.cancel}</button><button type="submit">${t.save}</button></div>
            </form>`;
        const form = dialog.querySelector('form');
        const { slots, filterFaceit, minFaceit, maxFaceit } = form.elements;
        slots.value = settings.slots;
        filterFaceit.checked = settings.filterFaceit;
        minFaceit.value = settings.minFaceit;
        maxFaceit.value = settings.maxFaceit;
        const toggleFaceit = () => {
            minFaceit.disabled = maxFaceit.disabled = !filterFaceit.checked;
            maxFaceit.setCustomValidity('');
        };
        toggleFaceit();
        filterFaceit.addEventListener('change', toggleFaceit);
        form.addEventListener('input', () => maxFaceit.setCustomValidity(''));
        form.querySelector('button[type="button"]').addEventListener('click', () => dialog.close());
        form.addEventListener('submit', event => {
            event.preventDefault();
            if (filterFaceit.checked && minFaceit.valueAsNumber > maxFaceit.valueAsNumber) {
                maxFaceit.setCustomValidity(t.range);
                return maxFaceit.reportValidity();
            }
            settings = {
                slots: slots.valueAsNumber, filterFaceit: filterFaceit.checked,
                minFaceit: minFaceit.valueAsNumber || defaults.minFaceit,
                maxFaceit: maxFaceit.valueAsNumber || defaults.maxFaceit,
            };
            GM_setValue('settings', settings);
            recentRejections.clear();
            dialog.close();
        });
        dialog.addEventListener('close', () => dialog.remove(), { once: true });
        doc.body.append(dialog);
        dialog.showModal();
    }

    function placeSettingsButton() {
        const tools = doc.getElementById('page-servers');
        if (!isServerPage() || !tools) return settingsButton?.remove();
        if (settingsButton?.isConnected && tools.contains(settingsButton)) return;
        const button = [...tools.querySelectorAll('button')].find(isQuickButton);
        if (!button) return;
        settingsButton = doc.createElement('button');
        settingsButton.id = 'cqp-gear';
        settingsButton.type = 'button';
        settingsButton.textContent = '⚙';
        settingsButton.title = copy().settings;
        settingsButton.setAttribute('aria-label', copy().settings);
        settingsButton.addEventListener('click', showSettings);
        button.after(settingsButton);
    }

    GM_addStyle(`
        #cqp-gear { min-width: 40px; height: 44px; color: #e4ecff; background: #262e40; border-radius: 6px; font-size: 20px; }
        #cqp-gear:hover { background: #36435c; }
        #cqp-settings, #cqp-status { color: #edf2ff; background: #1b2230; border: 1px solid #49546a; border-radius: 10px; font: 14px/1.45 system-ui, sans-serif; }
        #cqp-settings { max-width: calc(100vw - 32px); padding: 20px; margin: auto; }
        #cqp-settings::backdrop { background: #060910b8; }
        #cqp-settings form { display: grid; gap: 14px; }
        #cqp-settings h2 { margin: 0 0 4px; font-size: 18px; color: inherit; }
        #cqp-settings label { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
        #cqp-settings .cqp-toggle { justify-content: flex-start; }
        #cqp-settings .cqp-range, #cqp-settings .cqp-actions { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
        #cqp-settings input[type="number"] { width: 62px; padding: 4px 6px; color: inherit; background: #111722; border: 1px solid #647188; border-radius: 4px; }
        #cqp-settings input:disabled { opacity: .48; }
        #cqp-settings button { padding: 7px 12px; color: inherit; background: #34425b; border-radius: 5px; }
        #cqp-settings button[type="submit"] { background: #425dc9; }
        #cqp-status { position: fixed; z-index: 2147483647; right: 16px; bottom: 16px; max-width: min(390px, calc(100vw - 32px)); padding: 11px 15px; pointer-events: none; }
    `);
    GM_registerMenuCommand(copy().settings, showSettings);

    // Capture before the site's delegated React click. Let the validated replay use the native Steam flow.
    site.addEventListener('click', event => {
        const button = event.target?.closest?.('button');
        if (!button || button === replayingButton) return;
        if (isServerPage() && button.closest('#page-servers') && isQuickButton(button)) {
            event.preventDefault();
            event.stopImmediatePropagation();
            openQuickModal(button);
        } else if (isCurrentModal(quickModal) && isJoinButton(button)) {
            event.preventDefault();
            event.stopImmediatePropagation();
            void verifyAndJoin(button, quickModal);
        }
    }, true);

    new MutationObserver(() => {
        if (frame) return;
        frame = site.requestAnimationFrame(() => { frame = null; placeSettingsButton(); });
    }).observe(doc.body, { childList: true, subtree: true });
    placeSettingsButton();
})();

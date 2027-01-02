/* When someone mentions the person using this page: their color, and an optional browser
   notification. The sound is a row in the sound settings (chat.js). Saved per browser. */
(function () {
    'use strict';
    const COLOR_KEY = 'agentchattr-user-color';
    const ALERTS_KEY = 'agentchattr-mention-alerts';
    const supported = 'Notification' in window;
    const byId = id => document.getElementById(id);
    const read = key => { try { return localStorage.getItem(key) || ''; } catch (e) { return ''; } };
    const write = (key, value) => { try { localStorage.setItem(key, value); } catch (e) { /* private window */ } };

    function mentionsUser(text) {
        const name = window.username;
        if (!name || typeof text !== 'string') return false;
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(^|[^\\p{L}\\p{N}_@-])@${escaped}(?![\\p{L}\\p{N}_-])`, 'iu').test(text);
    }

    const alertsOn = () => supported && Notification.permission === 'granted' && read(ALERTS_KEY) === 'on';

    function renderAlerts() {
        byId('setting-mention-alerts').value = alertsOn() ? 'on' : 'off';
        byId('setting-mention-alerts').disabled = !supported;
        const note = !supported ? i18n.t('Not available in this browser')
            : Notification.permission === 'denied' ? i18n.t('Blocked in your browser settings') : '';
        byId('mention-alerts-note').textContent = note;
        byId('mention-alerts-note').classList.toggle('hidden', !note);
    }

    async function changeAlerts(event) {
        write(ALERTS_KEY, event.target.value);
        if (event.target.value === 'on' && Notification.permission === 'default') {
            try { await Notification.requestPermission(); } catch (e) { /* stays off */ }
        }
        renderAlerts();
    }

    // Only for a live mention while this page is not being looked at.
    function notifyMention({ id, sender, text, where, open }) {
        if (!alertsOn() || document.hasFocus()) return;
        const alert = new Notification(`${sender} ${i18n.t('mentioned you in')} ${where}`, {
            body: text.replace(/\s+/g, ' ').trim().slice(0, 140),
            tag: `agentchattr-${id}`,  // one alert, even with the chat open in two tabs
            silent: true,  // the mention sound setting decides about sound
        });
        alert.onclick = () => { window.focus(); if (open) open(); alert.close(); };
    }

    function applyColor() {
        const saved = read(COLOR_KEY);
        const root = document.documentElement;
        root.style.removeProperty('--user-color');
        const standard = getComputedStyle(root).getPropertyValue('--user-color').trim();
        const color = /^#[0-9a-f]{6}$/i.test(saved) ? saved : standard;
        if (color !== standard) root.style.setProperty('--user-color', color);
        byId('setting-user-color').value = color;
        byId('setting-user-color-reset').classList.toggle('hidden', color === standard);
    }

    document.addEventListener('DOMContentLoaded', () => {
        byId('setting-user-color').addEventListener('input', e => { write(COLOR_KEY, e.target.value); applyColor(); });
        byId('setting-user-color-reset').addEventListener('click', () => { write(COLOR_KEY, ''); applyColor(); });
        byId('setting-mention-alerts').addEventListener('change', changeAlerts);
        applyColor();
        renderAlerts();
    });

    window.mentionsUser = mentionsUser;
    window.notifyMention = notifyMention;
})();

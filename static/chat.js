/* agentchattr — WebSocket client */

// Session token injected by the server into the HTML page.
// Sent with every API call and WebSocket connection to authenticate.
const SESSION_TOKEN = window.__SESSION_TOKEN__ || "";

let ws = null;
let pendingAttachments = [];
let channelUploads = 0;
let autoScroll = true;
let reconnectTimer = null;
let username = 'user';
let agentConfig = {};  // { name: { color, label } } — registered instances (used for pills)
let baseColors = {};   // { name: { color, label } } — base agent colors (for message coloring)
let todos = {};  // { msg_id: "todo" | "done" }
let rules = [];  // array of rule objects from server
// Sticky @-tags per channel: the agents you tagged last in a channel are tagged again
// on your next untagged message there. Saved, so a reload keeps them.
const CHANNEL_MENTIONS_KEY = 'agentchattr-channel-mentions';
// Saved only when you tag or click a tag button; visiting a channel saves nothing.
const _savedMentions = (() => {
    try { return JSON.parse(localStorage.getItem(CHANNEL_MENTIONS_KEY) || '{}') || {}; } catch (e) { return {}; }
})();
let _channelMentions = { ..._savedMentions };
let activeMentions = new Set(_channelMentions[localStorage.getItem('agentchattr-channel') || 'general'] || []);
let _historyMentions = {};  // channel -> agents your newest loaded message there tagged
let replyingTo = null;  // { id, sender, text } or null
let unreadCount = 0;    // messages received while scrolled up
let lastMessageDate = null;  // track date for dividers (general channel)
let lastMessageDates = {};  // { channel: dateString } for per-channel dividers
let soundEnabled = false;  // suppress sounds during initial history load
let activeChannel = localStorage.getItem('agentchattr-channel') || 'general';
let channelList = ['general'];
let channelUnread = {};  // { channelName: count }
let agentHats = {};  // { agent_name: svg_string }
window.customRoles = [];  // saved custom roles from settings
let colorOverrides = JSON.parse(localStorage.getItem('agentchattr-color-overrides') || '{}');
let schedulesList = [];  // array of schedule objects from server

// Expose globals that extracted modules (sessions.js, jobs.js) read via window.*
// Using defineProperty so live values are always returned.
Object.defineProperty(window, 'SESSION_TOKEN', { get() { return SESSION_TOKEN; } });
Object.defineProperty(window, 'activeChannel', { get() { return activeChannel; } });
Object.defineProperty(window, 'channelList', { get() { return channelList; }, set(v) { channelList = v; } });
Object.defineProperty(window, 'channelUnread', { get() { return channelUnread; }, set(v) { channelUnread = v; } });
window._setActiveChannel = function(v) { activeChannel = v; };

function persistChannelMentions(channel, names) {
    _channelMentions[channel] = [...names];
    _savedMentions[channel] = [...names];
    try { localStorage.setItem(CHANNEL_MENTIONS_KEY, JSON.stringify(_savedMentions)); } catch (e) {}
}

// Tags stay remembered while an agent is away, but only connected agents are tagged.
function connectedMentions() {
    return [...activeMentions].filter(n => n in agentConfig);
}

function saveChannelMentions() {
    persistChannelMentions(activeChannel, activeMentions);
}

// Agents tagged in a message.
function taggedAgents(text) {
    const out = [];
    for (const m of String(text || '').matchAll(/@([\w][\w-]*)/g)) {
        const name = m[1].toLowerCase();
        if (agentConfig[name] && !out.includes(name)) out.push(name);
    }
    return out;
}

// Who has talked in each channel, or been tagged there by you, in its newest messages:
// their tag buttons are a lighter grey. Older pages loaded by scrolling up do not count,
// or a long channel would end up with every agent lit.
const _channelPeople = {};  // channel -> Set of lower-case names

function noteChannelPeople(channel, msg) {
    const people = _channelPeople[channel] || (_channelPeople[channel] = new Set());
    const sender = msg.sender.toLowerCase();
    const before = people.size;
    if (sender !== username.toLowerCase()) people.add(sender);
    else for (const m of msg.text.matchAll(/@([\w][\w-]*)/g)) people.add(m[1].toLowerCase());
    if (channel === activeChannel && people.size !== before) markChannelPeople();
}

function markChannelPeople() {
    const people = _channelPeople[activeChannel];
    for (const btn of document.querySelectorAll('.mention-toggle')) {
        btn.classList.toggle('in-channel', !!people && people.has(btn.dataset.agent.toLowerCase()));
    }
}

// You tagged these agents in this channel: they become its sticky tags.
function rememberChannelTags(channel, names) {
    if (!names.length) return;
    if (channel === activeChannel) {
        activeMentions = new Set(names);
        for (const btn of document.querySelectorAll('.mention-toggle')) {
            btn.classList.toggle('active', activeMentions.has(btn.dataset.agent));
        }
        saveChannelMentions();
        updateSchedulePopoverState();
    } else {
        persistChannelMentions(channel, names);
    }
}

// Channels with nothing saved yet start from the last message you tagged agents in.
function adoptHistoryMentions() {
    for (const [channel, names] of Object.entries(_historyMentions)) {
        if (channel in _savedMentions) continue;
        _channelMentions[channel] = [...names];
        if (channel === activeChannel && activeMentions.size === 0) {
            activeMentions = new Set(names);
            for (const btn of document.querySelectorAll('.mention-toggle')) {
                btn.classList.toggle('active', activeMentions.has(btn.dataset.agent));
            }
        }
    }
}
window._setPendingChannelSwitch = function(v) { pendingChannelSwitch = v; };
// scrollToBottom is set after function definition (see below)
Object.defineProperty(window, 'username', { get() { return username; } });
Object.defineProperty(window, 'agentConfig', { get() { return agentConfig; } });
Object.defineProperty(window, 'ws', { get() { return ws; } });
Object.defineProperty(window, 'soundEnabled', { get() { return soundEnabled; } });
Object.defineProperty(window, 'rules', { get() { return rules; }, set(v) { rules = v; } });
Object.defineProperty(window, 'autoScroll', { get() { return autoScroll; } });
Object.defineProperty(window, '_lastMentionedAgent', {
    get() { return _lastMentionedAgent; },
    set(v) { _lastMentionedAgent = v; },
});

// --- Notification sounds ---
const SOUND_OPTIONS = [
    { value: 'soft-chime', label: i18n.t('Soft Chime') },
    { value: 'bright-ping', label: i18n.t('Bright Ping') },
    { value: 'gentle-pop', label: i18n.t('Gentle Pop') },
    { value: 'alert-tone', label: i18n.t('Alert Tone') },
    { value: 'pluck', label: i18n.t('Pluck') },
    { value: 'click', label: i18n.t('Click') },
    { value: 'warm-bell', label: i18n.t('Warm Bell') },
    { value: 'none', label: i18n.t('None') },
];
const DEFAULT_SOUND = 'soft-chime';
const CROSS_CHANNEL_SOUND = 'pluck';
const MENTION_SOUND = 'gentle-pop';
let soundPrefs = JSON.parse(localStorage.getItem('agentchattr-sounds') || '{}');
const soundCache = {};

function playSound(soundName) {
    if (soundName === 'none') return;
    if (!soundCache[soundName]) {
        soundCache[soundName] = new Audio(`/static/sounds/${soundName}.mp3`);
    }
    const audio = soundCache[soundName];
    audio.currentTime = 0;
    audio.play().catch(() => {});  // ignore autoplay policy errors
}

function playNotificationSound(sender) {
    playSound(soundPrefs[sender.toLowerCase()] || soundPrefs['default'] || DEFAULT_SOUND);
}

function playCrossChannelSound() {
    playSound(soundPrefs['cross-channel'] || CROSS_CHANNEL_SOUND);
}

// '@me' cannot clash with an agent's name. Someone who muted the default sound keeps silence.
function mentionSound() {
    return soundPrefs['@me'] || (soundPrefs['default'] === 'none' ? 'none' : MENTION_SOUND);
}

function playMentionSound() {
    playSound(mentionSound());
}
window.playMentionSound = playMentionSound;
window.playCrossChannelSound = playCrossChannelSound;

function buildSoundSettings() {
    const container = document.getElementById('sound-settings');
    if (!container) return;
    container.innerHTML = '';

    // Default sound + mentions + cross-channel sound + per-agent rows
    const agents = ['default', '@me', 'cross-channel', ...Object.keys(agentConfig)];
    for (const name of agents) {
        const row = document.createElement('div');
        row.className = 'sound-row';
        const label = document.createElement('span');
        label.className = 'sound-label';
        label.textContent = name === 'default' ? i18n.t('Default sound')
            : name === '@me' ? i18n.t('Mentions of you')
            : name === 'cross-channel' ? i18n.t('Background alerts')
            : (agentConfig[name]?.label || name);
        const select = document.createElement('select');
        select.className = 'sound-select';
        select.dataset.agent = name;
        const currentVal = soundPrefs[name]
            || (name === 'default' ? DEFAULT_SOUND : name === '@me' ? mentionSound() : name === 'cross-channel' ? CROSS_CHANNEL_SOUND : '');
        for (const opt of SOUND_OPTIONS) {
            const o = document.createElement('option');
            o.value = opt.value;
            o.textContent = opt.label;
            if (currentVal === opt.value) o.selected = true;
            select.appendChild(o);
        }
        // Add "Use default" option for per-agent rows 
        if (!['default', '@me', 'cross-channel'].includes(name)) {
            const o = document.createElement('option');
            o.value = '';
            o.textContent = i18n.t('Use default');
            if (!soundPrefs[name]) o.selected = true;
            select.insertBefore(o, select.firstChild);
        }
        // Preview on change
        select.addEventListener('change', () => {
            const val = select.value;
            soundPrefs[name] = val;
            localStorage.setItem('agentchattr-sounds', JSON.stringify(soundPrefs));
            if (val && val !== 'none') {
                if (!soundCache[val]) soundCache[val] = new Audio(`/static/sounds/${val}.mp3`);
                soundCache[val].currentTime = 0;
                soundCache[val].play().catch(() => {});
            }
        });
        row.appendChild(label);
        row.appendChild(select);
        container.appendChild(row);
    }
}

// Real brand logo SVGs from Bootstrap Icons (MIT licensed)
const BRAND_AVATARS = {
    claude: `<svg viewBox="0 0 16 16" fill="white"><path d="m3.127 10.604 3.135-1.76.053-.153-.053-.085H6.11l-.525-.032-1.791-.048-1.554-.065-1.505-.08-.38-.081L0 7.832l.036-.234.32-.214.455.04 1.009.069 1.513.105 1.097.064 1.626.17h.259l.036-.105-.089-.065-.068-.064-1.566-1.062-1.695-1.121-.887-.646-.48-.327-.243-.306-.104-.67.435-.48.585.04.15.04.593.456 1.267.981 1.654 1.218.242.202.097-.068.012-.049-.109-.181-.9-1.626-.96-1.655-.428-.686-.113-.411a2 2 0 0 1-.068-.484l.496-.674L4.446 0l.662.089.279.242.411.94.666 1.48 1.033 2.014.302.597.162.553.06.17h.105v-.097l.085-1.134.157-1.392.154-1.792.052-.504.25-.605.497-.327.387.186.319.456-.045.294-.19 1.23-.37 1.93-.243 1.29h.142l.161-.16.654-.868 1.097-1.372.484-.545.565-.601.363-.287h.686l.505.751-.226.775-.707.895-.585.759-.839 1.13-.524.904.048.072.125-.012 1.897-.403 1.024-.186 1.223-.21.553.258.06.263-.218.536-1.307.323-1.533.307-2.284.54-.028.02.032.04 1.029.098.44.024h1.077l2.005.15.525.346.315.424-.053.323-.807.411-3.631-.863-.872-.218h-.12v.073l.726.71 1.331 1.202 1.667 1.55.084.383-.214.302-.226-.032-1.464-1.101-.565-.497-1.28-1.077h-.084v.113l.295.432 1.557 2.34.08.718-.112.234-.404.141-.444-.08-.911-1.28-.94-1.44-.759-1.291-.093.053-.448 4.821-.21.246-.484.186-.403-.307-.214-.496.214-.98.258-1.28.21-1.016.19-1.263.112-.42-.008-.028-.092.012-.953 1.307-1.448 1.957-1.146 1.227-.274.109-.477-.247.045-.44.266-.39 1.586-2.018.956-1.25.617-.723-.004-.105h-.036l-4.212 2.736-.75.096-.324-.302.04-.496.154-.162 1.267-.871z"/></svg>`,
    codex: `<svg viewBox="0 0 16 16" fill="white"><path d="M14.949 6.547a3.94 3.94 0 0 0-.348-3.273 4.11 4.11 0 0 0-4.4-1.934A4.1 4.1 0 0 0 8.423.2 4.15 4.15 0 0 0 6.305.086a4.1 4.1 0 0 0-1.891.948 4.04 4.04 0 0 0-1.158 1.753 4.1 4.1 0 0 0-1.563.679A4 4 0 0 0 .554 4.72a3.99 3.99 0 0 0 .502 4.731 3.94 3.94 0 0 0 .346 3.274 4.11 4.11 0 0 0 4.402 1.933c.382.425.852.764 1.377.995.526.231 1.095.35 1.67.346 1.78.002 3.358-1.132 3.901-2.804a4.1 4.1 0 0 0 1.563-.68 4 4 0 0 0 1.14-1.253 3.99 3.99 0 0 0-.506-4.716m-6.097 8.406a3.05 3.05 0 0 1-1.945-.694l.096-.054 3.23-1.838a.53.53 0 0 0 .265-.455v-4.49l1.366.778q.02.011.025.035v3.722c-.003 1.653-1.361 2.992-3.037 2.996m-6.53-2.75a2.95 2.95 0 0 1-.36-2.01l.095.057L5.29 12.09a.53.53 0 0 0 .527 0l3.949-2.246v1.555a.05.05 0 0 1-.022.041L6.473 13.3c-1.454.826-3.311.335-4.15-1.098m-.85-6.94A3.02 3.02 0 0 1 3.07 3.949v3.785a.51.51 0 0 0 .262.451l3.93 2.237-1.366.779a.05.05 0 0 1-.048 0L2.585 9.342a2.98 2.98 0 0 1-1.113-4.094zm11.216 2.571L8.747 5.576l1.362-.776a.05.05 0 0 1 .048 0l3.265 1.86a3 3 0 0 1 1.173 1.207 2.96 2.96 0 0 1-.27 3.2 3.05 3.05 0 0 1-1.36.997V8.279a.52.52 0 0 0-.276-.445m1.36-2.015-.097-.057-3.226-1.855a.53.53 0 0 0-.53 0L6.249 6.153V4.598a.04.04 0 0 1 .019-.04L9.533 2.7a3.07 3.07 0 0 1 3.257.139c.474.325.843.778 1.066 1.303.223.526.289 1.103.191 1.664zM5.503 8.575 4.139 7.8a.05.05 0 0 1-.026-.037V4.049c0-.57.166-1.127.476-1.607s.752-.864 1.275-1.105a3.08 3.08 0 0 1 3.234.41l-.096.054-3.23 1.838a.53.53 0 0 0-.265.455zm.742-1.577 1.758-1 1.762 1v2l-1.755 1-1.762-1z"/></svg>`,
    gemini: `<svg viewBox="0 0 65 65" fill="white"><path d="M32.447 0c.68 0 1.273.465 1.439 1.125a38.904 38.904 0 001.999 5.905c2.152 5 5.105 9.376 8.854 13.125 3.751 3.75 8.126 6.703 13.125 8.855a38.98 38.98 0 005.906 1.999c.66.166 1.124.758 1.124 1.438 0 .68-.464 1.273-1.125 1.439a38.902 38.902 0 00-5.905 1.999c-5 2.152-9.375 5.105-13.125 8.854-3.749 3.751-6.702 8.126-8.854 13.125a38.973 38.973 0 00-2 5.906 1.485 1.485 0 01-1.438 1.124c-.68 0-1.272-.464-1.438-1.125a38.913 38.913 0 00-2-5.905c-2.151-5-5.103-9.375-8.854-13.125-3.75-3.749-8.125-6.702-13.125-8.854a38.973 38.973 0 00-5.905-2A1.485 1.485 0 010 32.448c0-.68.465-1.272 1.125-1.438a38.903 38.903 0 005.905-2c5-2.151 9.376-5.104 13.125-8.854 3.75-3.749 6.703-8.125 8.855-13.125a38.972 38.972 0 001.999-5.905A1.485 1.485 0 0132.447 0z"/></svg>`,
    antigravity: `<svg viewBox="0 0 24 24" fill="white" fill-rule="evenodd"><path d="M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z"/></svg>`,
    kimi: `<svg viewBox="0 0 16 16" fill="white"><path d="M6 .278a.77.77 0 0 1 .08.858 7.2 7.2 0 0 0-.878 3.46c0 4.021 3.278 7.277 7.318 7.277q.792-.001 1.533-.16a.79.79 0 0 1 .81.316.73.73 0 0 1-.031.893A8.35 8.35 0 0 1 8.344 16C3.734 16 0 12.286 0 7.71 0 4.266 2.114 1.312 5.124.06A.75.75 0 0 1 6 .278"/></svg>`,
    qwen: `<svg viewBox="0 0 331 328" fill="white"><path d="M120 8l23 39-23 39h180l-23 39H102L77 82l43-74z"/><path d="M30 86h45l88 152-25 43H53l22-39h45L30 86z"/><path d="M143 280l22 39 90-156 22 39h45l-43-74-49 0-87 152z"/></svg>`,
    kilo: `<svg viewBox="48 48 129 132" fill="black"><path d="M66.44 63.01Q64.87 65.23 65.5 68.28A2.33 2.33 0 0 0 67.78 70.13L86.53 70.13A2.43 2.41 67.4 0 1 88.24 70.84L102.02 84.62A3.21 3.21 0 0 1 102.96 86.89L102.96 102.05A.81.81 0 0 1 102.15 102.86L89.67 102.86A.78.77 0 0 1 88.89 102.09L88.89 86.2A2.04 2.04 0 0 0 86.86 84.16Q74.44 84.1 69.34 83.99Q68.24 83.97 67.5 84.16Q65.99 84.54 66.64 85.33L66.35 87.63L65.35 102.17A.65.64 2.3 0 1 64.69 102.77L50.01 102.57L49.99 50.57A.6.59-90 0 1 50.58 49.97L66.18 49.97A.31.31 0 0 1 66.49 50.29L66.44 63.01Z"/><rect x="88.81" y="51" width="14.18" height="16.62" rx="1.08"/><path d="M122.05 63.79L122.05 51.91A1.15 1.14 90 0 1 123.19 50.76L142.37 50.76A4.57 4.56 67.6 0 1 145.61 52.11L153.94 60.44A3.97 3.94 23 0 1 155.1 63.28Q154.92 74.65 155.02 86.25C155.04 88.43 156.32 88.89 158.37 88.92Q166.52 89.04 173.16 88.88A.91.91 0 0 1 174.09 89.79L174.09 102.07A.79.79 0 0 1 173.3 102.86L123.01 102.86A.89.88-90 0 1 122.13 101.97L122.13 89.71A.8.79-89 0 1 122.95 88.91Q130.98 89.21 138 88.78Q140.89 88.61 140.89 85.47Q140.89 75.62 140.52 67.56A2.12 2.11-1.3 0 0 138.4 65.54L123.8 65.54A1.75 1.75 0 0 1 122.05 63.79Z"/><rect x="-6.95" y="-6.95" transform="translate(95.98,129.08) rotate(-0.3)" width="13.9" height="13.9" rx=".88"/><path d="M66.82 158.21Q67.07 158.47 68.12 158.47Q103 158.42 103.5 158.44A.63.62-.5 0 1 104.14 159.06L104.19 174.48A.5.5 0 0 1 103.69 174.98Q94.92 174.96 64.49 175.1C60.2 175.12 58.29 172.24 55.55 169.5C52.81 166.76 49.92 164.85 49.94 160.56Q50.03 130.13 50 121.36A.5.5 0 0 1 50.5 120.86L65.92 120.89A.63.62-89.6 0 1 66.54 121.53Q66.56 122.03 66.56 156.91Q66.56 157.96 66.82 158.21Z"/><path d="M151.27 140.92Q151.82 140.86 151.98 140.39A.33.33 0 0 0 151.67 139.95L139.26 139.95A.32.31 0 0 1 138.94 139.64L138.94 126.18A.55.55 0 0 1 139.5 125.63Q145.94 125.66 153.44 125.56Q156.57 125.51 159.56 124.49L163.35 124.52A1.49 1.48-22.2 0 1 164.36 124.94L173.85 134.44A4.03 4.02-67.7 0 1 175.04 137.3L175.04 161.14A.63.63 0 0 1 174.41 161.77L158.82 161.77A.4.39-90 0 1 158.43 161.37L158.43 141.62A.55.55 0 0 0 157.89 141.07L151.27 140.92Z"/><path d="M136.83 162.31Q137.51 162.99 138.52 163.02Q147.16 163.23 155.66 162.98A1.29 1.29 0 0 1 156.98 164.27L156.98 176.37A.7.69-.4 0 1 156.29 177.06L133.55 177.06A2.39 2.38-21.8 0 1 131.83 176.32Q131.43 175.93 127.32 171.82Q123.2 167.7 122.81 167.3A2.39 2.38-68.1 0 1 122.08 165.58L122.11 142.84A.7.69-89.5 0 1 122.8 142.15L134.9 142.16A1.29 1.29 0 0 1 136.18 143.48Q135.92 151.98 136.13 160.62Q136.15 161.63 136.83 162.31Z"/></svg>`,
    codebuddy: `<svg viewBox="0 0 52 52" fill="white"><path d="M30.5918 3.12856C30.984 2.77679 31.0078 2.7632 31.2955 2.74593C31.7615 2.71193 32.1882 2.93586 32.9147 3.59728C34.6119 5.13959 36.9755 8.30995 38.4449 11.0177L39.0125 12.0691L39.8143 12.4677C40.5885 12.8589 41.8587 13.6611 42.389 14.0913C42.6286 14.2894 42.6626 14.2934 42.912 14.1964C44.0375 13.7583 45.6494 14.3393 47.0714 15.7033C48.3516 16.9303 49.5781 19.0269 50.0478 20.7767C50.1164 21.0582 50.2074 21.6636 50.2405 22.1144C50.3477 23.6973 49.84 24.9617 48.8624 25.5341C48.6628 25.6493 48.6492 25.6807 48.6548 26.1783C48.6998 28.5492 48.0606 30.9165 46.7768 33.2244C45.3276 35.8156 42.7467 38.496 39.2544 41.0214C37.3789 42.3862 32.9421 44.9717 30.9361 45.8792C26.1304 48.0428 22.278 48.8718 18.9316 48.4618C16.9356 48.22 14.6761 47.4417 13.3392 46.5373C12.9873 46.294 12.9318 46.2791 12.6629 46.3561C11.2318 46.7671 9.35752 45.9219 7.76528 44.1544C7.13027 43.448 6.10508 41.7136 5.77273 40.7853C5.00409 38.6128 5.15721 36.6516 6.18105 35.4808C6.44522 35.1797 6.4538 35.1667 6.39603 34.6598C6.30065 33.8298 6.25703 32.6017 6.30061 31.809L6.33535 31.0683L5.22371 29.1019C3.50212 26.0386 2.40857 23.4663 1.98661 21.501C1.76389 20.4233 1.77734 19.9446 2.05091 19.5908C2.21741 19.3773 2.76347 19.1568 3.42155 19.0352C5.07869 18.7442 8.69327 19.0065 12.7142 19.7165L13.1316 19.789L14.0497 18.977C15.5733 17.6274 16.5858 16.8705 18.4518 15.707C20.3967 14.4901 22.5922 13.4895 25.064 12.6968L25.8564 12.4423L26.2926 11.2974C27.8535 7.17701 29.452 4.13917 30.5918 3.12856ZM17.5169 24.2439C15.7528 25.2625 14.8705 25.7716 14.2223 26.3423C11.5975 28.6536 10.6172 32.3151 11.7346 35.6292C12.0106 36.4475 12.5193 37.3301 13.5378 39.0941C14.5563 40.8582 15.0662 41.7401 15.637 42.3882C17.9483 45.0128 21.6091 45.9938 24.923 44.8764C25.7414 44.6004 26.6233 44.0909 28.3875 43.0724L38.5362 37.213C40.3004 36.1945 41.1826 35.6854 41.8308 35.1147C44.4555 32.8034 45.4363 29.1426 44.319 25.8286C44.043 25.0103 43.5343 24.1277 42.5158 22.3637C41.4974 20.5997 40.9873 19.7177 40.4166 19.0696C38.1053 16.4448 34.4441 15.4631 31.1301 16.5806C30.3118 16.8565 29.4297 17.3661 27.6656 18.3846L17.5169 24.2439Z"/></svg>`,
    copilot: `<svg viewBox="0 0 16 16" fill="white"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>`,
};
const USER_AVATAR = `<svg viewBox="0 0 32 32" fill="none"><circle cx="16" cy="12" r="5" fill="white" opacity="0.85"/><path d="M7 27C7 21.5 11 18 16 18C21 18 25 21.5 25 27" fill="white" opacity="0.85"/></svg>`;

function getAvatarSvg(sender) {
    const s = sender.toLowerCase();
    const resolved = resolveAgent(s);
    if (resolved) {
        if (BRAND_AVATARS[resolved]) return BRAND_AVATARS[resolved];
        // Use base field from agent config (handles custom names like "claudeypops" → claude)
        const cfg = agentConfig[resolved];
        if (cfg && cfg.base && BRAND_AVATARS[cfg.base]) return BRAND_AVATARS[cfg.base];
        // Fallback: parse base-N pattern (claude-2 → claude)
        const base = resolved.replace(/-\d+$/, '');
        if (base !== resolved && BRAND_AVATARS[base]) return BRAND_AVATARS[base];
    }
    // Fall back for offline agents: check config base, then parse pattern
    const cfg = agentConfig[s];
    if (cfg && cfg.base && BRAND_AVATARS[cfg.base]) return BRAND_AVATARS[cfg.base];
    const base = s.replace(/-\d+$/, '');
    if (BRAND_AVATARS[base]) return BRAND_AVATARS[base];
    return USER_AVATAR;
}

// --- Update check ---

async function checkForUpdate() {
    try {
        const resp = await fetch('/api/version_check', {
            headers: { 'X-Session-Token': SESSION_TOKEN },
        });
        if (!resp.ok) return;
        const data = await resp.json();
        const pill = document.getElementById('update-pill');
        if (!pill) return;

        const dismissed = localStorage.getItem('agentchattr-dismissed-version');
        if (data.state === 'current' || data.state === 'unknown' || dismissed === data.latest) {
            pill.classList.add('hidden');
            return;
        }

        const label = data.state === 'upstream_update' ? i18n.t('Upstream update available') : i18n.t('Update available');
        pill.href = data.url || 'https://github.com/bcurts/agentchattr/releases';
        pill.innerHTML = `<span>${label}</span><button class="update-dismiss" onclick="dismissUpdate(event, ${jsArg(data.latest)})" title="${i18n.t('Dismiss')}">&times;</button>`;
        pill.classList.remove('hidden');
    } catch {
        // Silent fail -- version check should never block the UI
    }
}

function dismissUpdate(e, version) {
    e.preventDefault();
    e.stopPropagation();
    localStorage.setItem('agentchattr-dismissed-version', version);
    const pill = document.getElementById('update-pill');
    if (pill) pill.classList.add('hidden');
}

// --- Init ---

function init() {
    // Configure marked for chat-style rendering
    marked.setOptions({
        breaks: true,      // single newline → <br>
        gfm: true,         // GitHub-flavored markdown
    });
    // Show HTML typed in a message as text instead of rendering it
    marked.use({ renderer: { html: token => escapeHtml(token.text) } });

    detectPlatform();
    fetchRoles();
    connectWebSocket();
    setupInput();
    setupDragDrop();
    setupPaste();
    setupScroll();
    setupSettingsKeys();
    setupKeyboardShortcuts();
    RulesPanel.init();
    Jobs.init();
    Sessions.init();
    Channels.init();
    checkForUpdate();

    // Dismiss channel edit controls when clicking outside channel bar
    document.addEventListener('click', (e) => {
        if (!e.target.closest('#channel-bar')) {
            document.querySelectorAll('.channel-tab.editing').forEach(t => t.classList.remove('editing'));
        }
    });
}

function renderMarkdown(text) {
    // Protect Windows paths from escape replacement (e.g. \tests → tab, \new → newline)
    const pathSlots = [];
    text = text.replace(/[A-Z]:[\\\/][\w\-.\\ \/]+/g, (m) => {
        pathSlots.push(m);
        return `\x00P${pathSlots.length - 1}\x00`;
    });
    // Unescape literal \n and \t that agents sometimes send as escaped text
    text = text.replace(/\\\\n/g, '\n').replace(/\\n/g, '\n').replace(/\\t/g, '\t');
    // Protect fenced code blocks and inline code by replacing them with placeholders
    var codeSlots = [];
    text = text.replace(/(```[\s\S]*?```|`[^`\n]+`)/g, function(match) {
        codeSlots.push(match);
        return '\x00C' + (codeSlots.length - 1) + '\x00';
    });
    // Escape HTML tag openers, leaving > for Marked to parse as a blockquote marker.
    text = text.replace(/</g, '&lt;');
    // Restore code blocks (angle brackets inside them stay unescaped)
    text = text.replace(/\x00C(\d+)\x00/g, function(_, i) { return codeSlots[parseInt(i)]; });
    // Restore paths
    text = text.replace(/\x00P(\d+)\x00/g, (_, i) => pathSlots[parseInt(i)]);
    // Parse markdown, then color @mentions, URLs, and file paths in the output
    let html = marked.parse(text);
    // Remove wrapping <p> tags for single-line messages to keep them inline
    const trimmed = html.trim();
    if (trimmed.startsWith('<p>') && trimmed.endsWith('</p>') && trimmed.indexOf('<p>', 1) === -1) {
        html = trimmed.slice(3, -4);
    }
    html = colorMentions(html);
    html = linkifyUrls(html);
    html = linkifyPaths(html);
    return sanitizeHtml(html);
}

// Last step for anything built from message text: keeps formatting and links, drops
// event handlers, scripts and javascript: links however they got in.
// The only style a message needs is the color of a name, so nothing can be drawn over the page.
function sanitizeHtml(html) {
    DOMPurify.addHook('uponSanitizeAttribute', keepOnlyColor);
    try {
        return _sanitizeHtml(html);
    } finally {
        DOMPurify.removeHook('uponSanitizeAttribute');
    }
}

function keepOnlyColor(node, attr) {
    if (attr.attrName === 'style' && !/^color: ?[^;:{}]+;?$/.test(attr.attrValue)) attr.keepAttr = false;
}

function _sanitizeHtml(html) {
    return DOMPurify.sanitize(html, {
        ALLOWED_TAGS: ['a', 'b', 'blockquote', 'br', 'code', 'del', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
            'hr', 'i', 'img', 'input', 'li', 'ol', 'p', 'pre', 'span', 'strong', 'table', 'tbody', 'td', 'th',
            'thead', 'tr', 'ul'],
        ALLOWED_ATTR: ['align', 'alt', 'checked', 'class', 'data-path', 'disabled', 'href', 'rel', 'src',
            'start', 'style', 'target', 'title', 'type'],
        ALLOW_DATA_ATTR: false,
        ALLOW_UNKNOWN_PROTOCOLS: true,  // editor links such as vscode:// keep working
    });
}

// Hats are drawings made by agents. Links are left out; simple animation is kept.
function sanitizeHat(svg) {
    return DOMPurify.sanitize(String(svg || ''), {
        USE_PROFILES: { svg: true, svgFilters: true },
        ADD_TAGS: ['animate'],
        FORBID_TAGS: ['a'],
    });
}

function linkifyUrls(html) {
    // Match http/https URLs not already inside an <a> tag.
    // We match tags first to skip them, then capture URLs in the same pass.
    return html.replace(/<a\b[^>]*>.*?<\/a>|(?<!["=])(https?:\/\/[^\s<>"')\]]+)/gs, (match, url) => {
        if (url) {
            return `<a href="${url}" target="_blank" rel="noopener">${url}</a>`;
        }
        return match;
    });
}

let serverPlatform = 'win32';  // default, updated on connect
async function detectPlatform() {
    try {
        const r = await fetch('/api/platform', { headers: { 'X-Session-Token': SESSION_TOKEN } });
        const data = await r.json();
        serverPlatform = data.platform || 'win32';
    } catch (e) { /* fallback to win32 */ }
}

function linkifyPaths(html) {
    // Windows paths: E:\foo\bar or E:/foo/bar
    html = html.replace(/(?<!["=\/])([A-Z]):[\\\/][\w\-.\\ \/]+/g, (match) => {
        return `<a class="file-link" href="#" data-path="${match}" title="${i18n.t('Open in file manager')}">${match}</a>`;
    });
    // Unix paths: /Users/..., /home/..., /tmp/..., /opt/..., /var/..., /etc/...
    if (serverPlatform !== 'win32') {
        html = html.replace(/(?<!["=\w])(\/(?:Users|home|tmp|opt|var|etc|usr)\/[\w\-.\/ ]+)/g, (match) => {
            return `<a class="file-link" href="#" data-path="${match}" title="${i18n.t('Open in file manager')}">${match}</a>`;
        });
    }
    return html;
}

document.addEventListener('click', (e) => {
    const link = e.target.closest?.('a.file-link[data-path]');
    if (!link) return;
    e.preventDefault();
    openPath(link.dataset.path);
});

async function openPath(path) {
    try {
        await fetch('/api/open-path', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Session-Token': SESSION_TOKEN },
            body: JSON.stringify({ path: path }),
        });
    } catch (err) {
        console.error(i18n.t('Failed to open path:'), err);
    }
}

function addCodeCopyButtons(container) {
    const blocks = container.querySelectorAll('pre');
    for (const pre of blocks) {
        if (pre.querySelector('.code-copy-btn')) continue;
        const btn = document.createElement('button');
        btn.className = 'code-copy-btn';
        btn.textContent = i18n.t('copy');
        btn.onclick = async (e) => {
            e.stopPropagation();
            const code = pre.querySelector('code')?.textContent || pre.textContent;
            try {
                await navigator.clipboard.writeText(code);
                btn.textContent = i18n.t('copied!');
                setTimeout(() => { btn.textContent = i18n.t('copy'); }, 1500);
            } catch (err) {
                btn.textContent = i18n.t('failed');
                setTimeout(() => { btn.textContent = i18n.t('copy'); }, 1500);
            }
        };
        pre.style.position = 'relative';
        pre.appendChild(btn);
    }
}

// Render saved history in small batches, without per-message layout reads.
let historyLoading = true;
let historyReceived = false;
let pendingHistory = [];
let pendingLiveEvents = [];
let historyScheduled = false;
let historyGeneration = 0;
// A task queue yields between batches and also runs in background tabs,
// where animation frames can be suspended.
const historyTasks = new MessageChannel();
historyTasks.port1.onmessage = (event) => {
    if (event.data === historyGeneration) renderHistoryBatch();
};

function setHistoryIndicator(visible) {
    const loader = document.getElementById('loading-indicator');
    if (!loader) return;
    const timeline = document.getElementById('timeline');
    const top = timeline.scrollTop;
    const height = loader.getBoundingClientRect().height;
    loader.classList.toggle('hidden', !visible);
    if (!autoScroll && top > height) {
        timeline.scrollTo({ top: top + loader.getBoundingClientRect().height - height, behavior: 'instant' });
    }
}

function scheduleHistoryRender() {
    if (!historyScheduled) {
        historyScheduled = true;
        historyTasks.port2.postMessage(historyGeneration);
    }
}

// Live messages that arrive while history is still drawing are shown at once, after
// a hidden anchor; history batches go in above the anchor. They keep their own date
// tracking until the history is done.
let liveAnchor = null;
let liveDates = {};
let showingLiveDuringHistory = false;

function showLiveDuringHistory(event) {
    const container = document.getElementById('messages');
    if (!liveAnchor || !liveAnchor.isConnected) {
        liveAnchor = document.createElement('div');
        liveAnchor.className = 'live-anchor';
        liveAnchor.style.display = 'none';
        container.appendChild(liveAnchor);
        liveDates = {};
    }
    const historyDates = lastMessageDates;
    lastMessageDates = liveDates;
    showingLiveDuringHistory = true;
    try {
        handleServerEvent(event);
    } finally {
        showingLiveDuringHistory = false;
        liveDates = lastMessageDates;
        lastMessageDates = historyDates;
    }
}

function finishLiveDuringHistory() {
    if (!liveAnchor) return;
    if (liveAnchor.isConnected) {
        // A live day divider that repeats the day history ended on is not needed.
        const seenChannel = new Set();
        for (let el = liveAnchor.nextElementSibling; el; ) {
            const next = el.nextElementSibling;
            if (el.classList.contains('date-divider') && !seenChannel.has(el.dataset.channel)) {
                seenChannel.add(el.dataset.channel);
                if (el.dataset.date === lastMessageDates[el.dataset.channel]) el.remove();
            }
            el = next;
        }
        liveAnchor.remove();
    }
    Object.assign(lastMessageDates, liveDates);
    liveAnchor = null;
    liveDates = {};
}

function renderHistoryBatch() {
    historyScheduled = false;
    const fragment = document.createDocumentFragment();
    for (const msg of pendingHistory.splice(0, 100)) {
        appendMessage(msg, { history: true, container: fragment });
    }
    const breadcrumbs = [...fragment.querySelectorAll('.job-breadcrumb')];
    const container = document.getElementById('messages');
    if (liveAnchor && liveAnchor.isConnected) container.insertBefore(fragment, liveAnchor);
    else container.appendChild(fragment);
    for (const el of breadcrumbs) window._collapseJobBreadcrumbs?.(container, el);
    if (autoScroll) scrollToBottom(true);
    if (pendingHistory.length) {
        scheduleHistoryRender();
    } else if (historyReceived) {
        historyLoading = false;
        finishLiveDuringHistory();
        soundEnabled = true;
        setHistoryIndicator(false);
        const events = pendingLiveEvents;
        pendingLiveEvents = [];
        for (const event of events) handleServerEvent(event);
        if (autoScroll) scrollToBottom(true);
        adoptHistoryMentions();
        fillChannelIfShort();
    }
}

// --- Older messages, loaded on demand ---
// The server sends only the newest messages of each channel; scrolling near the top
// fetches the page before the oldest one shown, and inserts it above without moving
// what you are looking at.
const OLDER_PAGE = 150;
const olderState = {};  // channel -> { loading, done }

async function loadOlderMessages(channel = activeChannel, waitIfBusy = false) {
    const st = olderState[channel] || (olderState[channel] = { loading: null, done: false });
    if (st.loading) return waitIfBusy ? st.loading : false;
    if (st.done || historyLoading) return false;
    st.loading = (async () => {
        const container = document.getElementById('messages');
        const first = container.querySelector(`.message[data-channel="${CSS.escape(channel)}"]`);
        if (!first || !Number(first.dataset.id)) { st.done = true; return false; }
        let msgs;
        try {
            const res = await fetch(`/api/messages?channel=${encodeURIComponent(channel)}&before_id=${Number(first.dataset.id)}&limit=${OLDER_PAGE}`,
                { headers: { 'X-Session-Token': SESSION_TOKEN } });
            if (!res.ok) return false;
            msgs = await res.json();
        } catch (e) {
            return false;
        }
        if (msgs.length < OLDER_PAGE) st.done = true;
        if (!msgs.length || !first.isConnected) return false;

        // Render the batch with its own day dividers.
        const fragment = document.createDocumentFragment();
        const savedDate = lastMessageDates[channel];
        lastMessageDates[channel] = undefined;
        for (const msg of msgs) appendMessage(msg, { history: true, older: true, container: fragment });
        const batchLastDate = lastMessageDates[channel];
        lastMessageDates[channel] = savedDate;

        // Keep the message you are looking at where it is: note it before changing anything.
        const timeline = document.getElementById('timeline');
        let seen = null, seenTop = 0;
        if (channel === activeChannel) {
            const viewTop = timeline.getBoundingClientRect().top;
            for (const el of container.querySelectorAll(`.message[data-channel="${CSS.escape(channel)}"]`)) {
                const top = el.getBoundingClientRect().top;
                if (top >= viewTop) { seen = el; seenTop = top; break; }
            }
        }
        // The divider above the old first message repeats the batch's last day: drop it.
        let insertAt = first;
        const prev = first.previousElementSibling;
        if (prev && prev.classList.contains('date-divider') && prev.dataset.channel === channel) {
            if (prev.dataset.date === batchLastDate) prev.remove();
            else insertAt = prev;
        }
        const breadcrumbs = [...fragment.querySelectorAll('.job-breadcrumb')];
        // Chrome's own scroll anchoring would also move the view, a frame later; one
        // correction only, so it is off while this one is made.
        timeline.style.overflowAnchor = 'none';
        container.insertBefore(fragment, insertAt);
        for (const el of breadcrumbs) window._collapseJobBreadcrumbs?.(container, el);
        if (seen) timeline.scrollTo({ top: timeline.scrollTop + seen.getBoundingClientRect().top - seenTop, behavior: 'instant' });
        requestAnimationFrame(() => requestAnimationFrame(() => { timeline.style.overflowAnchor = ''; }));
        return true;
    })();
    try {
        return await st.loading;
    } finally {
        st.loading = null;
    }
}

// A channel shorter than the window cannot be scrolled up, so fill it until it can.
async function fillChannelIfShort() {
    const timeline = document.getElementById('timeline');
    const channel = activeChannel;
    for (let i = 0; i < 10 && channel === activeChannel; i++) {
        if (timeline.scrollHeight > timeline.clientHeight + 200) break;
        if (!(await loadOlderMessages(channel))) break;
        if (autoScroll) scrollToBottom(true);
    }
}
window.fillChannelIfShort = fillChannelIfShort;

// --- WebSocket ---

function handleServerEvent(event) {
    if (historyLoading && event.type === 'message' && !showingLiveDuringHistory) {
        // A new message is shown now, not after the whole history has drawn.
        showLiveDuringHistory(event);
        return;
    }
    if (historyLoading && !showingLiveDuringHistory
            && ['edit', 'message_update', 'delete', 'clear', 'channel_renamed', 'agent_renamed'].includes(event.type)) {
        pendingLiveEvents.push(event);
        return;
    }
    if (event.type === 'history') {
        // Take the whole history in before drawing it. Drawing as it arrives made the
        // connection wait on the drawing, and a new message queued behind it all.
        pendingHistory.push(...event.messages);
        return;
    }
    if (event.type === 'history_complete') {
        historyReceived = true;
        scheduleHistoryRender();
        return;
    }
    // Emit through Hub for modules to subscribe (PR 1 seam)
    Hub.emit(event.type, event);
    if (event.type === 'message_update') {
        // Re-render an updated message in-place (e.g. decision card resolved)
        const updated = event.message;
        if (updated && updated.id != null) {
            const existing = document.querySelector(`.message[data-id="${updated.id}"]`);
            if (existing && updated.type === 'decision') {
                // Update just the choices area within the bubble
                const choicesEl = existing.querySelector('.decision-choices');
                const meta = updated.metadata || {};
                if (choicesEl && meta.resolved) {
                    choicesEl.innerHTML = `<div class="decision-resolved">${i18n.t('You chose:')} <strong>${escapeHtml(meta.chosen || '')}</strong></div>`;
                }
            }
        }
    } else if (event.type === 'message') {
        if (document.getElementById(`message-${event.data.id}`)) return;
        // Play notification sound for new messages from others (not joins, not when focused)
        if (soundEnabled && !document.hasFocus() && event.data.type !== 'join' && event.data.type !== 'leave' && event.data.type !== 'summary' && event.data.sender && event.data.sender.toLowerCase() !== username.toLowerCase()) {
            const { id, sender, text, channel = 'general' } = event.data;
            if (mentionsUser(text)) {
                playMentionSound();
                notifyMention({ id, sender, text, where: `#${channel}`, open: () => window.switchChannel(channel) });
            } else {
                playNotificationSound(sender);
            }
        }
        appendMessage(event.data);
    } else if (event.type === 'agent_renamed') {
        renameInAgentOrder(event.old_name, event.new_name);
        // Migrate active mentions before the agents config rebuild
        if (activeMentions.has(event.old_name)) {
            activeMentions.delete(event.old_name);
            activeMentions.add(event.new_name);
        }
        for (const people of Object.values(_channelPeople)) {
            if (people.delete(event.old_name)) people.add(event.new_name);
        }
        // Migrate the per-channel remembered toggles too
        for (const lists of [_channelMentions, _savedMentions]) {
            for (const arr of Object.values(lists)) {
                const idx = arr.indexOf(event.old_name);
                if (idx !== -1) arr[idx] = event.new_name;
            }
        }
        try { localStorage.setItem(CHANNEL_MENTIONS_KEY, JSON.stringify(_savedMentions)); } catch (e) {}
        // Update sender name, color, and avatar on all existing messages in the DOM
        const newColor = getColor(event.new_name);
        const newAvatar = getAvatarSvg(event.new_name);
        const newAgentKey = (resolveAgent(event.new_name.toLowerCase()) || event.new_name).toLowerCase();
        const newHat = agentHats[newAgentKey] || '';
        document.querySelectorAll('#messages .message').forEach(el => {
            // Regular chat messages
            const senderEl = el.querySelector('.msg-sender');
            if (senderEl && senderEl.textContent === event.old_name) {

                senderEl.textContent = event.new_name;
                senderEl.style.color = newColor;
                // Update bubble accent color
                const bubble = el.querySelector('.chat-bubble');
                if (bubble) bubble.style.setProperty('--bubble-color', newColor);
                // Update avatar
                const avatarWrap = el.querySelector('.avatar-wrap');
                if (avatarWrap) {
                    avatarWrap.dataset.agent = newAgentKey;
                    const avatar = avatarWrap.querySelector('.avatar');
                    if (avatar) {
                        avatar.style.backgroundColor = newColor;
                        avatar.innerHTML = newAvatar;
                    }
                    // Update hat
                    let hatEl = avatarWrap.querySelector('.hat-overlay');
                    if (newHat) {
                        if (!hatEl) {
                            hatEl = document.createElement('div');
                            hatEl.className = 'hat-overlay';
                            avatarWrap.appendChild(hatEl);
                        }
                        hatEl.dataset.agent = newAgentKey;
                        hatEl.innerHTML = newHat;
                    } else if (hatEl) {
                        hatEl.remove();
                    }
                }
            }
            // Join/leave messages (separate structure, no .msg-sender)
            const joinText = el.querySelector('.join-text strong');
            if (joinText && joinText.textContent === event.old_name) {

                joinText.textContent = event.new_name;
                joinText.style.color = newColor;
                const joinDot = el.querySelector('.join-dot');
                if (joinDot) joinDot.style.background = newColor;
            }
        });
    } else if (event.type === 'agents') {
        applyAgentConfig(event.data);
    } else if (event.type === 'base_colors') {
        baseColors = event.data || {};
    } else if (event.type === 'todos') {
        todos = {};
        for (const [id, status] of Object.entries(event.data)) {
            todos[parseInt(id)] = status;
        }
    } else if (event.type === 'todo_update') {
        const d = event.data;
        if (d.status === null) {
            delete todos[d.id];
        } else {
            todos[d.id] = d.status;
        }
        updateTodoState(d.id, d.status);
    } else if (event.type === 'status') {
        updateStatus(event.data);
    } else if (event.type === 'typing') {
        updateTyping(event.agent, event.active);
    } else if (event.type === 'settings') {
        applySettings(event.data);
    } else if (event.type === 'delete') {
        handleDeleteBroadcast(event.ids);
    } else if (event.type === 'rules' || event.type === 'decisions') {
        rules = event.data || [];
        renderRulesPanel();
        updateRulesBadge();
    } else if (event.type === 'rule' || event.type === 'decision') {
        handleRuleEvent(event.action, event.data);
    } else if (event.type === 'hats') {
        agentHats = Object.fromEntries(Object.entries(event.data || {}).map(([name, svg]) => [name, sanitizeHat(svg)]));
        updateAllHats();
    } else if (event.type === 'schedules') {
        schedulesList = event.data || [];
        renderSchedulesBar();
    } else if (event.type === 'schedule') {
        handleScheduleEvent(event.action, event.data);
    } else if (event.type === 'pending_instance') {
        // A new 2nd+ instance registered — queue naming lightbox
        _pendingNameQueue.push({
            name: event.name,
            label: event.label || event.name,
            color: event.color || '#888',
            base: event.base || '',
        });
        _showNextPendingName();
    } else if (event.type === 'channel_renamed') {
        // Migrate per-channel client state to the new name
        const channelIndex = channelList.indexOf(event.old_name);
        if (channelIndex !== -1) {
            channelList = [...channelList];
            channelList[channelIndex] = event.new_name;
        }
        if (channelUnread[event.old_name] !== undefined) {
            channelUnread[event.new_name] = channelUnread[event.old_name];
            delete channelUnread[event.old_name];
        }
        if (_channelPeople[event.old_name]) {
            _channelPeople[event.new_name] = _channelPeople[event.old_name];
            delete _channelPeople[event.old_name];
        }
        if (_channelMentions[event.old_name] !== undefined) {
            _channelMentions[event.new_name] = _channelMentions[event.old_name];
            delete _channelMentions[event.old_name];
        }
        if (_savedMentions[event.old_name] !== undefined) {
            persistChannelMentions(event.new_name, _savedMentions[event.old_name]);
            delete _savedMentions[event.old_name];
            localStorage.setItem(CHANNEL_MENTIONS_KEY, JSON.stringify(_savedMentions));
        }
        if (pendingChannelSwitch === event.old_name) {
            pendingChannelSwitch = event.new_name;
        }
        // Migrate data-channel on existing DOM elements
        const container = document.getElementById('messages');
        for (const el of container.children) {
            if ((el.dataset.channel || 'general') === event.old_name) {
                el.dataset.channel = event.new_name;
            }
        }
        // Update per-channel date tracking
        if (lastMessageDates[event.old_name]) {
            lastMessageDates[event.new_name] = lastMessageDates[event.old_name];
            delete lastMessageDates[event.old_name];
        }
        // Update active channel if we were on the renamed one
        if (activeChannel === event.old_name) {
            activeChannel = event.new_name;
            localStorage.setItem('agentchattr-channel', event.new_name);
            Store.set('activeChannel', event.new_name);
        }
        filterMessagesByChannel();
        renderChannelTabs();
    } else if (event.type === 'edit') {
        // A message was edited/demoted — re-render it in place
        const updatedMsg = event.message;
        if (updatedMsg && updatedMsg.id != null) {
            const el = document.querySelector(`.message[data-id="${updatedMsg.id}"]`);
            if (el) {
                // Insert a fresh message after the old one, then remove the old
                const placeholder = document.createElement('div');
                el.after(placeholder);
                el.remove();
                // Temporarily hijack container to insert at the right spot
                const container = document.getElementById('messages');
                appendMessage(updatedMsg, { history: true });
                // Move the newly appended message to where the old one was
                const newEl = container.lastElementChild;
                if (newEl && newEl.dataset.id == updatedMsg.id) {
                    placeholder.replaceWith(newEl);
                } else {
                    placeholder.remove();
                }
            }
        }
    } else if (event.type === 'clear') {
        const _clearDbgList = document.getElementById('jobs-list');
        const _clearDbgBefore = _clearDbgList ? _clearDbgList.children.length : -1;
        console.log('CLEAR_DEBUG clear event received, channel=' + (event.channel || 'ALL'), 'jobs-panel-children-before=' + _clearDbgBefore);
        const clearChannel = event.channel || null;
        if (clearChannel) {
            // Per-channel clear: remove only messages from that channel
            const container = document.getElementById('messages');
            const toRemove = [];
            for (const el of container.children) {
                const isDivider = el.classList.contains('date-divider');
                if ((el.dataset.id || isDivider) && (el.dataset.channel || 'general') === clearChannel) {
                    toRemove.push(el);
                }
            }
            toRemove.forEach(el => el.remove());
            // Clean up orphaned date dividers and reset tracking
            delete lastMessageDates[clearChannel];
            filterMessagesByChannel();
        } else {
            // Full clear (all channels)
            document.getElementById('messages').innerHTML = '';
            lastMessageDate = null;
            lastMessageDates = {};
        }
        dayFloatRefresh();
        requestAnimationFrame(() => {
            const _clearDbgAfter = _clearDbgList ? _clearDbgList.children.length : -1;
            console.log('CLEAR_DEBUG after clear (next frame), jobs-panel-children=' + _clearDbgAfter);
        });
    } else if (event.type === 'reload') {
        // Server requests full page reload (e.g. after import)
        location.reload();
    }
}

function connectWebSocket() {
    if (liveAnchor && liveAnchor.isConnected) liveAnchor.remove();
    liveAnchor = null;
    liveDates = {};
    historyGeneration++;
    historyScheduled = false;
    historyLoading = true;
    historyReceived = false;
    pendingHistory = [];
    pendingLiveEvents = [];
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(SESSION_TOKEN)}`);

    ws.onopen = () => {
        console.log('WebSocket connected');
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
    };

    ws.onmessage = (e) => handleServerEvent(JSON.parse(e.data));

    ws.onclose = (e) => {
        // Server sends 4003 when session token is invalid (server restarted).
        // Auto-reload to pick up the fresh token from the new HTML page.
        if (e.code === 4003) {
            console.warn('Session token rejected (server restarted?) — reloading page...');
            location.reload();
            return;
        }
        console.log('Disconnected, reconnecting in 2s...');
        soundEnabled = false;  // suppress sounds during reconnect history replay
        historyGeneration++;
        historyScheduled = false;
        historyLoading = true;
        historyReceived = false;
        pendingHistory = [];
        pendingLiveEvents = [];
        setHistoryIndicator(true);
        reconnectTimer = setTimeout(connectWebSocket, 2000);
    };

    ws.onerror = (err) => {
        console.error('WebSocket error:', err);
        ws.close();
    };
}

// --- Date dividers ---

function getMessageDate(msg) {
    // msg.time is "HH:MM:SS" — we also need the date
    // Use msg.timestamp (epoch) if available, otherwise try to infer from today
    if (msg.timestamp) {
        return new Date(msg.timestamp * 1000).toDateString();
    }
    // Fallback: assume today (messages from history might not have timestamps)
    return new Date().toDateString();
}

function formatDateDivider(dateStr) {
    const date = new Date(dateStr);
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);

    if (date.toDateString() === today.toDateString()) return i18n.t('Today');
    if (date.toDateString() === yesterday.toDateString()) return i18n.t('Yesterday');

    return date.toLocaleDateString(i18n.locale === 'zh-CN' ? 'zh-CN' : 'en-GB', {
        weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'
    });
}

function maybeInsertDateDivider(container, msg) {
    const msgDate = getMessageDate(msg);
    const channel = msg.channel || 'general';
    const lastDate = lastMessageDates[channel];
    
    if (msgDate !== lastDate) {
        lastMessageDates[channel] = msgDate;
        const divider = document.createElement('div');
        divider.className = 'date-divider';
        divider.dataset.channel = channel;
        divider.dataset.date = msgDate;
        divider.innerHTML = `<span>${formatDateDivider(msgDate)}</span>`;
        if (channel !== activeChannel) {
            divider.style.display = 'none';
        }
        container.appendChild(divider);
    }
}

// --- Floating day indicator ---

let dayFloatDividers = null;   // live HTMLCollection — follows divider add/remove
let dayFloatFadeTimer = null;
let dayFloatRafPending = false;

function dayFloatLabel() {
    if (!dayFloatDividers) {
        const container = document.getElementById('messages');
        if (!container) return null;
        dayFloatDividers = container.getElementsByClassName('date-divider');
    }
    const scroll = document.getElementById('timeline');
    if (!scroll) return null;
    const top = scroll.getBoundingClientRect().top;
    let label = null;
    for (const d of dayFloatDividers) {
        if (d.style.display === 'none') continue;
        if (d.getBoundingClientRect().top <= top) {
            label = d.textContent;
        } else {
            break;
        }
    }
    return label;
}

function dayFloatHide() {
    const float = document.getElementById('day-float');
    if (!float) return;
    if (dayFloatFadeTimer) { clearTimeout(dayFloatFadeTimer); dayFloatFadeTimer = null; }
    float.classList.remove('visible');
}

function dayFloatOnScroll() {
    if (dayFloatRafPending) return;
    dayFloatRafPending = true;
    requestAnimationFrame(() => {
        dayFloatRafPending = false;
        const float = document.getElementById('day-float');
        if (!float) return;
        const label = dayFloatLabel();
        if (!label) { dayFloatHide(); return; }
        float.querySelector('span').textContent = label;
        float.classList.add('visible');
        if (dayFloatFadeTimer) clearTimeout(dayFloatFadeTimer);
        dayFloatFadeTimer = setTimeout(() => {
            dayFloatFadeTimer = null;
            float.classList.remove('visible');
        }, 1200);
    });
}

function dayFloatRefresh() {
    // Recompute without starting the show/fade cycle: swap the label if the
    // pill is relevant, hide (cancelling any fade) if no day is above the top.
    const float = document.getElementById('day-float');
    if (!float) return;
    const label = dayFloatLabel();
    if (!label) { dayFloatHide(); return; }
    float.querySelector('span').textContent = label;
}

// --- Messages ---

function appendMessage(msg, options = {}) {
    // History replay and a live delivery can contain the same saved message.
    if (document.getElementById(`message-${msg.id}`)) return;
    const container = options.container || document.getElementById('messages');

    // Insert date divider if needed
    maybeInsertDateDivider(container, msg);

    const el = document.createElement('div');
    el.className = 'message';
    el.id = `message-${msg.id}`;
    el.dataset.id = msg.id;
    const msgChannel = msg.channel || 'general';
    el.dataset.channel = msgChannel;

    if (msg.type === 'join' || msg.type === 'leave') {
        el.classList.add('join-msg');
        const color = getColor(msg.sender);
        el.innerHTML = `<span class="join-dot" style="background: ${color}"></span><span class="join-text"><strong style="color: ${color}">${escapeHtml(msg.sender)}</strong> ${msg.type === 'join' ? i18n.t('joined') : i18n.t('left')}</span>`;
    } else if (msg.type === 'summary') {
        el.classList.add('summary-msg');
        const color = getColor(msg.sender);
        el.innerHTML = `<div class="summary-card"><span class="summary-pill">${i18n.t('Summary')}</span><span class="summary-author" style="color: ${color}">${escapeHtml(msg.sender)}</span><div class="summary-text">${escapeHtml(msg.text)}</div></div>`;
    } else if (msg.type === 'job_proposal') {
        el.classList.add('proposal-msg');
        const meta = msg.metadata || {};
        const title = escapeHtml(meta.title || '');
        const body = meta.body ? renderMarkdown(meta.body) : '';
        const color = getColor(msg.sender);
        const status = meta.status || 'pending';
        const isPending = status === 'pending';
        el.dataset.proposalTitle = meta.title || '';
        el.dataset.proposalBody = meta.body || '';
        el.dataset.proposalSender = msg.sender || '';
        el.innerHTML = `
            <div class="proposal-card ${isPending ? '' : 'proposal-resolved'}">
                <div class="proposal-header">
                    <span class="proposal-pill">${i18n.t('Job Proposal')}</span>
                    <span class="proposal-author" style="color: ${color}">${escapeHtml(msg.sender)}</span>
                </div>
                <div class="proposal-title">${title}</div>
                ${body ? `<div class="proposal-body">${body}</div>` : ''}
                ${isPending ? `
                    <div class="proposal-actions">
                        <button class="proposal-accept" onclick="acceptProposal(${msg.id})">${i18n.t('Accept')}</button>
                        <button class="proposal-request-changes" onclick="requestChangesProposal(${msg.id})">${i18n.t('Request Changes')}</button>
                        <button class="proposal-dismiss" onclick="dismissProposal(${msg.id})">${i18n.t('Dismiss')}</button>
                    </div>
                ` : `
                    <div class="proposal-status-resolved">${status === 'accepted' ? i18n.t('Accepted') : i18n.t('Dismissed')}</div>
                `}
            </div>
            ${!isPending ? `<div class="msg-actions"><button class="reply-btn" onclick="startReply(${msg.id}, event)">${i18n.t('reply')}</button><button class="delete-btn" onclick="deleteClick(${msg.id}, event)" title="${i18n.t('Delete')}">${i18n.t('del')}</button></div>` : ''}`;
    } else if (msg.type === 'rule_proposal') {
        el.classList.add('proposal-msg');
        const meta = msg.metadata || {};
        const ruleText = escapeHtml(meta.text || msg.text || '');
        const color = getColor(msg.sender);
        const status = meta.status || 'pending';
        const isPending = status === 'pending';
        el.innerHTML = `
            <div class="proposal-card rule-proposal-card ${isPending ? '' : 'proposal-resolved'}">
                <div class="proposal-header">
                    <span class="proposal-pill rule-proposal-pill">${i18n.t('Rule Proposal')}</span>
                    <span class="proposal-author" style="color: ${color}">${escapeHtml(msg.sender)}</span>
                </div>
                <div class="rule-proposal-text">${ruleText}</div>
                ${isPending ? `
                    <div class="proposal-actions">
                        <button class="proposal-accept" onclick="resolveRuleProposal(${msg.id}, 'activate')">${i18n.t('Activate')}</button>
                        <button class="proposal-request-changes" onclick="resolveRuleProposal(${msg.id}, 'draft')">${i18n.t('Add to drafts')}</button>
                        <button class="proposal-dismiss" onclick="dismissRuleProposal(${msg.id})">${i18n.t('Dismiss')}</button>
                    </div>
                ` : `
                    <div class="proposal-status-resolved">${status === 'activated' ? i18n.t('Activated') : status === 'drafted' ? i18n.t('Added to drafts') : i18n.t('Dismissed')}</div>
                `}
            </div>
            ${!isPending ? `<div class="msg-actions"><button class="reply-btn" onclick="startReply(${msg.id}, event)">${i18n.t('reply')}</button><button class="delete-btn" onclick="deleteClick(${msg.id}, event)" title="${i18n.t('Delete')}">${i18n.t('del')}</button></div>` : ''}`;
    } else if (window._messageRenderers && window._messageRenderers[msg.type]) {
        window._messageRenderers[msg.type](el, msg);
    } else if (msg.type === 'system' || msg.sender === 'system') {
        el.classList.add('system-msg');
        el.innerHTML = `<span class="msg-text">${escapeHtml(msg.text)}</span>`;
    } else {
        const isError = msg.text.startsWith('[') && msg.text.includes('error');
        if (isError) el.classList.add('error-msg');

        if (!options.older) noteChannelPeople(msgChannel, msg);

        // Update last mentioned agent if message is from user (Ben)
        if (msg.sender.toLowerCase() === username.toLowerCase()) {
            const tagged = taggedAgents(msg.text);
            if (tagged.length) {
                if (options.history) _historyMentions[msgChannel] = tagged;
                else rememberChannelTags(msgChannel, tagged);
            }
            const mentions = msg.text.match(/@(\w[\w-]*)/g);
            if (mentions) {
                const lastMention = mentions[mentions.length - 1].slice(1).toLowerCase();
                // Check against registered agents (agentConfig keys are name labels)
                if (agentConfig[lastMention]) {
                    _lastMentionedAgent = lastMention;
                }
            }
        }

        let textHtml = styleHashtags(renderMarkdown(msg.text));

        const senderColor = getColor(msg.sender);
        const isSelf = msg.sender.toLowerCase() === username.toLowerCase();
        el.classList.add(isSelf ? 'self' : 'other');

        let attachmentsHtml = '';
        if (msg.attachments && msg.attachments.length > 0) {
            attachmentsHtml = '<div class="msg-attachments">';
            for (const att of msg.attachments) {
                attachmentsHtml += attachmentMarkup(att);
            }
            attachmentsHtml += '</div>';
        }

        const todoStatus = todos[msg.id] || null;

        // Reply quote (if this message is a reply)
        let replyHtml = '';
        if (msg.reply_to !== undefined && msg.reply_to !== null) {
            const parentEl = document.querySelector(`.message[data-id="${msg.reply_to}"]`);
            if (parentEl) {
                const parentSender = parentEl.querySelector('.msg-sender')?.textContent || '?';
                const parentText = parentEl.dataset.rawText || parentEl.querySelector('.msg-text')?.textContent || '';
                const truncated = parentText.length > 80 ? parentText.slice(0, 80) + '...' : parentText;
                const parentColor = parentEl.querySelector('.msg-sender')?.style.color || 'var(--text-dim)';
                replyHtml = `<div class="reply-quote" onclick="scrollToMessage(${Number(msg.reply_to)})"><span class="reply-sender" style="color: ${parentColor}">${escapeHtml(parentSender)}</span> ${escapeHtml(truncated)}</div>`;
            } else if (msg.reply_quote) {
                // The parent is older than what the page has loaded; the server sent its opening.
                const q = msg.reply_quote;
                const qText = q.text.length > 80 ? q.text.slice(0, 80) + '...' : q.text;
                replyHtml = `<div class="reply-quote" onclick="scrollToMessage(${Number(msg.reply_to)})"><span class="reply-sender" style="color: ${getColor(q.sender)}">${escapeHtml(q.sender)}</span> ${escapeHtml(qText)}</div>`;
            }
        }

        const agentKey = (resolveAgent(msg.sender.toLowerCase()) || msg.sender).toLowerCase();
        const hatSvg = agentHats[agentKey] || '';
        const hatHtml = hatSvg ? `<div class="hat-overlay" data-agent="${escapeHtml(agentKey)}">${hatSvg}</div>` : '';
        const avatarHtml = `<div class="avatar-wrap" data-agent="${escapeHtml(agentKey)}"><div class="avatar" style="background-color: ${senderColor}">${getAvatarSvg(msg.sender)}</div>${hatHtml}</div>`;

        const statusLabel = todoStatusLabel(todoStatus);
        el.dataset.rawText = msg.text;
        const senderRole = _agentRoles[msg.sender] || '';
        const roleClass = senderRole ? 'bubble-role has-role' : 'bubble-role';
        const rolePillHtml = !isSelf ? `<button class="${roleClass}" onclick="showBubbleRolePicker(this, ${jsArg(msg.sender)})" title="${senderRole ? escapeHtml(roleLabel(senderRole)) : i18n.t('Set role')}">${senderRole ? escapeHtml(roleLabel(senderRole)) : i18n.t('choose a role')}</button>` : '';
        // Inline decision choices (if present)
        let choicesHtml = '';
        const meta = msg.metadata || {};
        const choicesList = meta.choices || [];
        if (msg.type === 'decision' && choicesList.length > 0) {
            if (meta.resolved) {
                choicesHtml = `<div class="decision-choices"><div class="decision-resolved">${i18n.t('You chose:')} <strong>${escapeHtml(meta.chosen || '')}</strong></div></div>`;
            } else {
                choicesHtml = '<div class="decision-choices">' + choicesList.map(c =>
                    `<button class="decision-choice" onclick="resolveDecision(${msg.id}, ${jsArg(c)})">${escapeHtml(c)}</button>`
                ).join('') + '</div>';
            }
        }
        el.innerHTML = `<div class="todo-strip"></div>${isSelf ? '' : avatarHtml}<div class="chat-bubble" style="--bubble-color: ${senderColor}">${replyHtml}<div class="bubble-header"><span class="msg-sender" style="color: ${senderColor}">${escapeHtml(msg.sender)}</span>${rolePillHtml}<span class="msg-time">${escapeHtml(msg.time || '')}</span><span class="msg-num">#${msg.id}</span></div><div class="msg-text">${textHtml}</div>${choicesHtml}${attachmentsHtml}<button class="convert-job-pill" onclick="startJobFromMessage(${msg.id}); event.stopPropagation();" title="${i18n.t('Convert to job')}">${i18n.t('convert to job')}</button><button class="bubble-copy" onclick="copyMessage(${msg.id}, event)" title="${i18n.t('Copy message')}"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></button></div><div class="msg-actions"><button class="reply-btn" onclick="startReply(${msg.id}, event)">${i18n.t('reply')}</button><button class="todo-hint" onclick="todoCycle(${msg.id}); event.stopPropagation();">${statusLabel}</button><button class="delete-btn" onclick="deleteClick(${msg.id}, event)" title="${i18n.t('Delete')}">${i18n.t('del')}</button></div>`;
        if (todoStatus) el.classList.add('msg-todo', `msg-todo-${todoStatus}`);
        if (msg.metadata?.session_output) el.classList.add('session-output');

        // Add copy buttons to code blocks
        addCodeCopyButtons(el);
    }

    // Hide messages from other channels
    if (msgChannel !== activeChannel) {
        el.style.display = 'none';
        // Track unread for background channels (skip joins/leaves and initial history load)
        if (!options.history && soundEnabled && msg.type !== 'join' && msg.type !== 'leave') {
            channelUnread[msgChannel] = (channelUnread[msgChannel] || 0) + 1;
            renderChannelTabs();
            // Cross-channel messages from others, only when focused: a soft pluck, or the mention sound
            if (document.hasFocus() && msg.sender && msg.sender.toLowerCase() !== username.toLowerCase()) {
                if (mentionsUser(msg.text)) playMentionSound();
                else if (msg.type === 'chat') playCrossChannelSound();
            }
        }
    }

    container.appendChild(el);

    // Collapse consecutive job_created messages into a group
    if (!options.history && msg.type === 'job_created' && window._collapseJobBreadcrumbs) {
        window._collapseJobBreadcrumbs(container, el);
    }

    if (options.history || msgChannel !== activeChannel) return;  // history scrolls once per batch

    if (autoScroll) {
        scrollToBottom();
    } else {
        unreadCount++;
        updateScrollAnchor();
    }
}

function getSenderClass(sender) {
    const s = sender.toLowerCase();
    if (s === 'system') return 'system';
    if (resolveAgent(s)) return 'agent';
    // Check base colors for offline agents
    const base = s.replace(/-\d+$/, '');
    if (base in baseColors) return 'agent';
    return 'user';
}

function resolveAgent(name) {
    const s = name.toLowerCase();
    if (s in agentConfig) return s;
    // Try prefix match: "gemini-cli" → "gemini"
    for (const key of Object.keys(agentConfig)) {
        if (s.startsWith(key)) return key;
    }
    return null;
}

function getColor(sender) {
    const s = sender.toLowerCase();
    if (s === 'system') return 'var(--system-color)';
    const resolved = resolveAgent(s);
    if (resolved) {
        if (colorOverrides[resolved]) return colorOverrides[resolved];
        return agentConfig[resolved].color;
    }
    // Check overrides for unresolved names too
    if (colorOverrides[s]) return colorOverrides[s];
    // Fall back to base agent colors (for historical messages from offline agents)
    const base = s.replace(/-\d+$/, '');
    if (colorOverrides[base]) return colorOverrides[base];
    if (base in baseColors) return baseColors[base].color;
    return 'var(--user-color)';
}

function colorMentions(textHtml) {
    // Match any @word — we'll resolve color per match
    return textHtml.replace(/@(\w[\w-]*)/gi, (match, name) => {
        const lower = name.toLowerCase();
        if (lower === 'both' || lower === 'all') {
            return `<span class="mention" style="color: var(--accent)">@${name}</span>`;
        }
        const resolved = resolveAgent(lower);
        if (resolved) {
            const color = getColor(resolved);
            return `<span class="mention" style="color: ${color}">@${name}</span>`;
        }
        // Non-agent mention (e.g. @ben, @user) — use user color
        return `<span class="mention" style="color: var(--user-color)">@${name}</span>`;
    });
}

function scrollToBottom(instant = false) {
    const timeline = document.getElementById('timeline');
    timeline.scrollTo({ top: timeline.scrollHeight, behavior: instant ? 'instant' : 'auto' });
    unreadCount = 0;
    updateScrollAnchor();
}
window.scrollToBottom = scrollToBottom;
window.appendMessage = appendMessage;

function updateScrollAnchor() {
    const anchor = document.getElementById('scroll-anchor');
    if (autoScroll) {
        anchor.classList.add('hidden');
    } else {
        anchor.classList.remove('hidden');
        const badge = anchor.querySelector('.unread-badge');
        if (badge) {
            badge.textContent = unreadCount;
            badge.style.display = unreadCount > 0 ? 'flex' : 'none';
        }
    }
    repositionScrollAnchor();
}

function repositionScrollAnchor() {
    const anchor = document.getElementById('scroll-anchor');
    if (!anchor) return;
    const footer = document.querySelector('footer');
    if (footer) {
        anchor.style.bottom = (footer.offsetHeight + 12) + 'px';
    }
    const timeline = document.getElementById('timeline');
    if (timeline) {
        const rect = timeline.getBoundingClientRect();
        anchor.style.left = (rect.left + rect.width / 2) + 'px';
    }
}

// --- Agents ---

function applyAgentConfig(data) {
    agentConfig = {};
    for (const [name, cfg] of Object.entries(data)) {
        agentConfig[name.toLowerCase()] = cfg;
    }
    agentConfig = sortAgents(agentConfig);
    afterAgentDrag(() => {
        buildStatusPills();
        buildMentionToggles();
        buildSoundSettings();
    });
    // Re-color any messages already rendered (e.g. from a reconnect)
    recolorMessages();
    updateJobReplyTargetUI();
}

// After a drag: put the pills and buttons already on the page in the new order
function reorderAgents() {
    agentConfig = sortAgents(agentConfig);
    const names = Object.keys(agentConfig);
    for (const id of ['agent-status', 'mention-toggles']) {
        const bar = document.getElementById(id);
        const scroll = bar.scrollLeft;
        bar.append(...[...bar.children].sort((a, b) => names.indexOf(a.dataset.agent) - names.indexOf(b.dataset.agent)));
        bar.scrollLeft = scroll;
    }
    buildSoundSettings();
}

function recolorMessages() {
    const msgs = document.querySelectorAll('.message[data-id]');
    for (const el of msgs) {
        const sender = el.querySelector('.msg-sender');
        if (!sender) continue;
        const name = sender.textContent.trim();
        const color = getColor(name);
        sender.style.color = color;
        // Update bubble color
        const bubble = el.querySelector('.chat-bubble');
        if (bubble) bubble.style.setProperty('--bubble-color', color);
        // Update avatar color
        const avatar = el.querySelector('.avatar');
        if (avatar) avatar.style.backgroundColor = color;
        // Re-render markdown with updated mention colors and hashtags
        const textEl = el.querySelector('.msg-text');
        if (textEl && el.dataset.rawText) {
            textEl.innerHTML = styleHashtags(renderMarkdown(el.dataset.rawText));
            addCodeCopyButtons(el);
        }
    }
}

// --- Hats ---

function updateAllHats() {
    // Update hat overlays on all message avatars
    document.querySelectorAll('.avatar-wrap[data-agent]').forEach(wrap => {
        const agent = wrap.dataset.agent;
        const svg = agentHats[agent] || '';
        let overlay = wrap.querySelector('.hat-overlay');

        if (svg) {
            if (!overlay) {
                overlay = document.createElement('div');
                overlay.className = 'hat-overlay';
                overlay.dataset.agent = agent;
                wrap.appendChild(overlay);
            }
            overlay.innerHTML = svg;
        } else {
            if (overlay) overlay.remove();
        }
    });
}

// --- Hat drag-to-trash ---

const TRASH_SVG = `<svg viewBox="0 0 20 20" fill="none" width="20" height="20"><rect x="4" y="6" width="12" height="12" rx="1.5" stroke="currentColor" stroke-width="1.3"/><path d="M3 6h14" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><path d="M8 3h4v3H8z" stroke="currentColor" stroke-width="1.2"/><rect class="trash-lid" x="3" y="4.5" width="14" height="2" rx="0.5" fill="currentColor" style="transform-origin: 10px 5.5px"/></svg>`;

let hatDragState = null;  // { agent, ghostEl, originRect, trashEl, wrapEl }

document.addEventListener('mousedown', (e) => {
    const overlay = e.target.closest('.hat-overlay');
    if (!overlay || hatDragState) return;
    e.preventDefault();

    const agent = overlay.dataset.agent;
    const wrap = overlay.closest('.avatar-wrap');
    if (!wrap) return;

    const rect = overlay.getBoundingClientRect();

    // Create drag ghost (fixed position, follows cursor)
    const ghost = document.createElement('div');
    ghost.className = 'hat-drag-ghost';
    ghost.innerHTML = overlay.innerHTML;
    ghost.style.width = rect.width + 'px';
    ghost.style.height = rect.height + 'px';
    ghost.style.left = rect.left + 'px';
    ghost.style.top = rect.top + 'px';
    document.body.appendChild(ghost);

    // Hide original overlay
    overlay.style.visibility = 'hidden';

    // Create trash can to the left of the avatar-wrap
    const trash = document.createElement('div');
    trash.className = 'hat-trash';
    trash.innerHTML = TRASH_SVG;
    wrap.appendChild(trash);
    // Force reflow then show
    trash.offsetHeight;
    trash.classList.add('visible');

    hatDragState = { agent, ghostEl: ghost, originRect: rect, trashEl: trash, wrapEl: wrap, overlayEl: overlay };
});

document.addEventListener('mousemove', (e) => {
    if (!hatDragState) return;
    const { ghostEl, trashEl } = hatDragState;

    // Move ghost to follow cursor (centered on cursor)
    ghostEl.style.left = (e.clientX - ghostEl.offsetWidth / 2) + 'px';
    ghostEl.style.top = (e.clientY - ghostEl.offsetHeight / 2) + 'px';

    // Check proximity to trash for highlight
    const trashRect = trashEl.getBoundingClientRect();
    const ghostCX = e.clientX;
    const ghostCY = e.clientY;
    const overTrash = ghostCX >= trashRect.left - 12 && ghostCX <= trashRect.right + 12 &&
                      ghostCY >= trashRect.top - 12 && ghostCY <= trashRect.bottom + 12;
    trashEl.classList.toggle('hover', overTrash);
});

document.addEventListener('mouseup', (e) => {
    if (!hatDragState) return;
    const { agent, ghostEl, originRect, trashEl, wrapEl, overlayEl } = hatDragState;

    // Check if dropped on trash
    const trashRect = trashEl.getBoundingClientRect();
    const overTrash = e.clientX >= trashRect.left - 12 && e.clientX <= trashRect.right + 12 &&
                      e.clientY >= trashRect.top - 12 && e.clientY <= trashRect.bottom + 12;

    if (overTrash) {
        // Snap ghost to trash center, shrink, fade out
        ghostEl.style.transition = 'all 0.25s ease-in';
        ghostEl.style.left = (trashRect.left + trashRect.width / 2 - ghostEl.offsetWidth / 2) + 'px';
        ghostEl.style.top = (trashRect.top + trashRect.height / 2 - ghostEl.offsetHeight / 2) + 'px';
        ghostEl.style.transform = 'scale(0.2)';
        ghostEl.style.opacity = '0';

        // Chomp animation on trash
        trashEl.classList.remove('hover');
        trashEl.classList.add('chomping');

        // Send DELETE to server
        fetch(`/api/hat/${agent}`, {
            method: 'DELETE',
            headers: { 'X-Session-Token': SESSION_TOKEN },
        }).catch(err => console.error('Hat delete failed:', err));

        // Cleanup after animation
        setTimeout(() => {
            ghostEl.remove();
            trashEl.remove();
            if (overlayEl) overlayEl.remove();
        }, 600);
    } else {
        // Return ghost to original position
        ghostEl.style.transition = 'all 0.3s ease';
        ghostEl.style.left = originRect.left + 'px';
        ghostEl.style.top = originRect.top + 'px';

        // Fade out trash
        trashEl.classList.remove('hover', 'visible');

        setTimeout(() => {
            ghostEl.remove();
            trashEl.remove();
            overlayEl.style.visibility = '';
        }, 300);
    }

    hatDragState = null;
});

// Cancel hat drag on Escape
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && hatDragState) {
        const { ghostEl, originRect, trashEl, overlayEl } = hatDragState;
        ghostEl.style.transition = 'all 0.3s ease';
        ghostEl.style.left = originRect.left + 'px';
        ghostEl.style.top = originRect.top + 'px';
        trashEl.classList.remove('hover', 'visible');
        setTimeout(() => {
            ghostEl.remove();
            trashEl.remove();
            overlayEl.style.visibility = '';
        }, 300);
        hatDragState = null;
    }
});

function buildStatusPills() {
    const container = document.getElementById('agent-status');
    container.innerHTML = '';
    for (const [name, cfg] of Object.entries(agentConfig)) {
        const pill = document.createElement('div');
        pill.className = 'status-pill';
        if (cfg.state === 'pending') pill.classList.add('pending');
        pill.id = `status-${name}`;
        pill.dataset.agent = name;
        pill.title = `@${name}`;  // Tooltip: canonical name for manual @-typing
        pill.style.setProperty('--agent-color', colorOverrides[name] || cfg.color || '#4ade80');
        pill.innerHTML = `<span class="status-dot"></span><span class="status-label">${escapeHtml(cfg.label || name)}</span>`;
        // Left-click to toggle pill popover (rename + role + color)
        pill.addEventListener('click', (e) => {
            e.stopPropagation();
            // Toggle: close if this pill's popover is already open
            const existing = document.querySelector(`.pill-popover[data-agent="${name}"]`);
            if (existing) { existing.remove(); return; }
            const mode = cfg.state === 'pending' ? 'pending' : 'rename';
            showPillPopover(pill, {
                name, label: cfg.label || name, color: cfg.color || '#888',
                base: cfg.base || '', mode,
            });
        });
        container.appendChild(pill);
    }
}

// --- Role presets (shared by pill popover + bubble picker) ---

const ROLE_PRESETS = [
    { label: 'Planner', emoji: '📋' },
    { label: 'Designer', emoji: '✨' },
    { label: 'Architect', emoji: '🏛️' },
    { label: 'Builder', emoji: '🔨' },
    { label: 'Reviewer', emoji: '🔍' },
    { label: 'Researcher', emoji: '🔬' },
    { label: 'Red Team', emoji: '🛡️' },
    { label: 'Wry', emoji: '🍸' },
    { label: 'Unhinged', emoji: '🤪' },
    { label: 'Hype', emoji: '🎉' },
];

// --- Agent naming lightbox ---

const _pendingNameQueue = [];
let _nameModalActive = false;

function _showNextPendingName() {
    if (_nameModalActive || _pendingNameQueue.length === 0) return;
    const next = _pendingNameQueue.shift();
    // Only show if still pending in agentConfig
    const cfg = agentConfig[next.name];
    if (cfg && cfg.state === 'pending') {
        const pillEl = document.getElementById(`status-${next.name}`);
        showPillPopover(pillEl || null, { ...next, mode: 'pending' });
    } else {
        _showNextPendingName(); // skip stale entries
    }
}

function showAgentNameModal(opts) {
    // opts: { name, label, color, base, mode: 'pending' | 'rename' }
    _nameModalActive = true;
    let modal = document.getElementById('agent-name-modal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'agent-name-modal';
        modal.className = 'agent-name-modal hidden';
        modal.innerHTML = `
            <div class="agent-name-dialog">
                <div class="agent-name-header">
                    <div class="agent-name-avatar"></div>
                    <h3 class="agent-name-title"></h3>
                </div>
                <p class="agent-name-subtitle"></p>
                <input type="text" class="agent-name-input" maxlength="24" spellcheck="false" autocomplete="off" />
                <div class="agent-name-actions">
                    <button class="agent-name-cancel">${i18n.t('Cancel')}</button>
                    <button class="agent-name-confirm">${i18n.t('Confirm')}</button>
                </div>
            </div>`;
        // Close on backdrop click
        modal.addEventListener('click', (e) => {
            if (e.target === modal) _closeAgentNameModal();
        });
        document.body.appendChild(modal);
    }

    const avatarEl = modal.querySelector('.agent-name-avatar');
    const titleEl = modal.querySelector('.agent-name-title');
    const subtitleEl = modal.querySelector('.agent-name-subtitle');
    const inputEl = modal.querySelector('.agent-name-input');
    const cancelBtn = modal.querySelector('.agent-name-cancel');
    const confirmBtn = modal.querySelector('.agent-name-confirm');

    // Set agent color accent
    modal.style.setProperty('--agent-color', opts.color);

    // Avatar from brand
    const brandKey = opts.base || opts.name.replace(/-\d+$/, '');
    avatarEl.innerHTML = BRAND_AVATARS[brandKey] || USER_AVATAR;
    avatarEl.style.background = opts.color;

    if (opts.mode === 'pending') {
        const familyLabel = (baseColors[opts.base] || {}).label || opts.base || 'agent';
        titleEl.textContent = i18n.t('Name this agent');
        subtitleEl.textContent = `${i18n.t('A new')} ${familyLabel} ${i18n.t('instance connected')}`;
    } else {
        titleEl.textContent = i18n.t('Rename agent');
        subtitleEl.textContent = `${i18n.t('Current ID: @')}${opts.name}`;
    }

    inputEl.value = opts.label;
    inputEl.placeholder = opts.label;

    // Remove old listeners by cloning
    const newCancel = cancelBtn.cloneNode(true);
    cancelBtn.parentNode.replaceChild(newCancel, cancelBtn);
    const newConfirm = confirmBtn.cloneNode(true);
    confirmBtn.parentNode.replaceChild(newConfirm, confirmBtn);

    newCancel.addEventListener('click', () => _closeAgentNameModal());
    newConfirm.addEventListener('click', () => {
        const label = inputEl.value.trim();
        if (!label) return;
        if (ws && ws.readyState === WebSocket.OPEN) {
            if (opts.mode === 'pending') {
                ws.send(JSON.stringify({ type: 'name_pending', name: opts.name, label }));
            } else {
                ws.send(JSON.stringify({ type: 'rename_agent', name: opts.name, label }));
            }
        }
        _closeAgentNameModal();
    });

    // Enter key confirms
    inputEl.onkeydown = (e) => {
        if (e.key === 'Enter') { newConfirm.click(); e.preventDefault(); }
        if (e.key === 'Escape') { _closeAgentNameModal(); e.preventDefault(); }
    };

    modal.classList.remove('hidden');
    // Focus and select input text after animation frame
    requestAnimationFrame(() => { inputEl.focus(); inputEl.select(); });
}

function _closeAgentNameModal() {
    const modal = document.getElementById('agent-name-modal');
    if (modal) modal.classList.add('hidden');
    _nameModalActive = false;
    // Show next pending if queued
    setTimeout(_showNextPendingName, 200);
}

// --- Pill popover (rename + role) ---

function showPillPopover(pillEl, opts) {
    if (opts.mode === 'pending') _nameModalActive = true;

    document.querySelectorAll('.pill-popover').forEach(p => p.remove());

    const popover = document.createElement('div');
    popover.className = 'pill-popover';
    popover.dataset.agent = opts.name;
    popover.style.setProperty('--agent-color', colorOverrides[opts.name] || opts.color);

    const currentRole = (_agentRoles[opts.name] || '').toLowerCase();
    const roleChipsHtml = ROLE_PRESETS.map(p =>
        `<button class="role-preset-chip pill-role-chip ${currentRole === p.label.toLowerCase() ? 'active' : ''}" data-role="${escapeHtml(p.label)}">${p.emoji} ${escapeHtml(i18n.t(p.label))}</button>`
    ).join('');
    const customChipsHtml = (window.customRoles || [])
        .filter(r => r && !ROLE_PRESETS.some(p => p.label.toLowerCase() === r.toLowerCase()))
        .map(r =>
            `<button class="role-preset-chip pill-role-chip pill-custom-chip ${currentRole === r.toLowerCase() ? 'active' : ''}" data-role="${escapeHtml(r)}"><span class="pill-custom-label">${escapeHtml(r)}</span><span class="pill-custom-trash"><svg width="10" height="10" viewBox="0 0 16 16" fill="none"><path d="M3 4h10M6 4V3h4v1M5 4v8.5h6V4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg></span><span class="pill-custom-confirm"><span class="pill-confirm-yes">&#10003;</span><span class="pill-confirm-no">&#10005;</span></span></button>`
        ).join('');

    popover.innerHTML = `
        <div class="pill-popover-section">
            <label class="pill-popover-label">${opts.mode === 'pending' ? i18n.t('Name this agent') : i18n.t('Rename')}</label>
            <div class="pill-popover-rename-row">
                <input type="text" class="pill-popover-input" value="${escapeHtml(opts.label)}" maxlength="24" spellcheck="false" />
                <button class="pill-popover-confirm">${opts.mode === 'pending' ? i18n.t('Confirm') : i18n.t('Rename')}</button>
            </div>
        </div>
        <div class="pill-popover-section">
            <label class="pill-popover-label">${i18n.t('Role')}</label>
            <div class="pill-popover-roles">
                <button class="role-preset-chip pill-role-chip ${!currentRole ? 'active' : ''}" data-role="">${i18n.t('None')}</button>
                ${roleChipsHtml}
                ${customChipsHtml}
            </div>
            <div class="pill-popover-custom-row">
                <input type="text" class="pill-popover-custom-input" placeholder="${i18n.t('Custom role...')}" maxlength="20" />
            </div>
        </div>
        ${(() => {
            // Resolve the actual current color: override → pill CSS var → config → fallback
            let current = colorOverrides[opts.name] || '';
            if (!current && pillEl) {
                const computed = getComputedStyle(pillEl).getPropertyValue('--agent-color').trim();
                if (computed && !computed.startsWith('var(')) current = computed;
            }
            if (!current) current = opts.color || '';
            current = current.toLowerCase();
            const swatches = ['#ef4444','#da7756','#f97316','#f59e0b','#84cc16','#10a37f','#14b8a6','#06b6d4','#1783ff','#4285f4','#6366f1','#8b5cf6','#ec4899','#ff6b35'];
            const matchesSwatch = swatches.some(c => current === c.toLowerCase());
            const colorInputVal = (current && !current.startsWith('var(')) ? current : (opts.color || '#888888');
            return `<div class="pill-popover-section">
                <label class="pill-popover-label">${i18n.t('Color')}</label>
                <div class="pill-popover-colors">
                    ${swatches.map(c =>
                        `<button class="color-swatch ${current === c.toLowerCase() ? 'active' : ''}" data-color="${c}" style="background:${c}" title="${c}"></button>`
                    ).join('')}
                </div>
                <div class="pill-popover-color-custom">
                    <input type="color" class="pill-popover-color-input ${!matchesSwatch ? 'active' : ''}" value="${escapeHtml(colorInputVal)}" title="${i18n.t('Pick custom color')}" />
                    <button class="pill-popover-color-reset" title="${i18n.t('Reset to default')}">${i18n.t('Reset')}</button>
                </div>
            </div>`;
        })()}
    `;

    const inputEl = popover.querySelector('.pill-popover-input');
    const confirmBtn = popover.querySelector('.pill-popover-confirm');
    const customInput = popover.querySelector('.pill-popover-custom-input');

    const closePopover = () => {
        popover.remove();
        document.removeEventListener('click', outsideClickHandler, true);
        if (opts.mode === 'pending') {
            _nameModalActive = false;
            setTimeout(_showNextPendingName, 200);
        }
    };

    const outsideClickHandler = (e) => {
        if (!popover.contains(e.target) && !(pillEl && pillEl.contains(e.target))) {
            closePopover();
        }
    };

    confirmBtn.addEventListener('click', () => {
        const label = inputEl.value.trim();
        if (!label) return;
        if (ws && ws.readyState === WebSocket.OPEN) {
            if (opts.mode === 'pending') {
                ws.send(JSON.stringify({ type: 'name_pending', name: opts.name, label }));
            } else {
                ws.send(JSON.stringify({ type: 'rename_agent', name: opts.name, label }));
            }
        }
        closePopover();
    });

    inputEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { confirmBtn.click(); e.preventDefault(); }
        if (e.key === 'Escape') { closePopover(); e.preventDefault(); }
    });

    popover.querySelectorAll('.pill-role-chip').forEach(chip => {
        chip.addEventListener('click', () => {
            const role = chip.dataset.role || '';
            _setRole(opts.name, role);
            closePopover();
        });
    });

    // Custom chip: trash icon → confirm mode (red chip with tick/cross)
    popover.querySelectorAll('.pill-custom-chip').forEach(chip => {
        const trash = chip.querySelector('.pill-custom-trash');
        const confirmEl = chip.querySelector('.pill-custom-confirm');
        const yesBtn = chip.querySelector('.pill-confirm-yes');
        const noBtn = chip.querySelector('.pill-confirm-no');

        if (trash) trash.addEventListener('click', (e) => {
            e.stopPropagation();
            chip.classList.add('confirm-delete');
        });
        if (yesBtn) yesBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            _deleteCustomRole(chip.dataset.role);
            chip.remove();
        });
        if (noBtn) noBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            chip.classList.remove('confirm-delete');
        });
    });

    customInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            const val = customInput.value.trim();
            if (val) { _setRole(opts.name, val); closePopover(); }
            e.preventDefault();
        }
        if (e.key === 'Escape') { closePopover(); e.preventDefault(); }
    });

    // --- Color picker handlers ---
    const applyColorOverride = (color) => {
        colorOverrides[opts.name] = color;
        localStorage.setItem('agentchattr-color-overrides', JSON.stringify(colorOverrides));
        // Update pill color
        const pillToUpdate = document.getElementById(`status-${opts.name}`);
        if (pillToUpdate) pillToUpdate.style.setProperty('--agent-color', color);
        popover.style.setProperty('--agent-color', color);
        // Recolor all messages
        recolorMessages();
        // Rebuild mention toggles with new colors
        buildMentionToggles();
        // Update active swatch + color input highlight
        const swatchColors = [];
        popover.querySelectorAll('.color-swatch').forEach(s => {
            const match = s.dataset.color.toLowerCase() === color.toLowerCase();
            s.classList.toggle('active', match);
            swatchColors.push(s.dataset.color.toLowerCase());
        });
        const colorInput = popover.querySelector('.pill-popover-color-input');
        if (colorInput) {
            colorInput.value = color;
            // Highlight color input if color doesn't match any swatch
            colorInput.classList.toggle('active', !swatchColors.includes(color.toLowerCase()));
        }
    };

    popover.querySelectorAll('.color-swatch').forEach(swatch => {
        swatch.addEventListener('click', (e) => {
            e.stopPropagation();
            applyColorOverride(swatch.dataset.color);
        });
    });

    const colorInput = popover.querySelector('.pill-popover-color-input');
    if (colorInput) {
        colorInput.addEventListener('input', (e) => {
            applyColorOverride(e.target.value);
        });
    }

    const resetBtn = popover.querySelector('.pill-popover-color-reset');
    if (resetBtn) {
        resetBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            delete colorOverrides[opts.name];
            localStorage.setItem('agentchattr-color-overrides', JSON.stringify(colorOverrides));
            const defaultColor = opts.color || '#888';
            const pillToUpdate = document.getElementById(`status-${opts.name}`);
            if (pillToUpdate) pillToUpdate.style.setProperty('--agent-color', defaultColor);
            popover.style.setProperty('--agent-color', defaultColor);
            recolorMessages();
            buildMentionToggles();
            popover.querySelectorAll('.color-swatch').forEach(s => s.classList.remove('active'));
            if (colorInput) colorInput.value = defaultColor;
        });
    }

    document.body.appendChild(popover);

    if (pillEl) {
        const rect = pillEl.getBoundingClientRect();
        const popoverWidth = 280;
        let left;
        // If pill is in the right half of the screen, align popover's right edge to pill's right edge
        if (rect.right + popoverWidth - rect.width > window.innerWidth - 12) {
            left = rect.right - popoverWidth;
        } else {
            left = rect.left;
        }
        // Final clamp to keep on screen
        left = Math.max(12, Math.min(left, window.innerWidth - popoverWidth - 12));
        popover.style.top = `${rect.bottom + 8}px`;
        popover.style.left = `${left}px`;
    } else {
        popover.style.top = '50%';
        popover.style.left = '50%';
        popover.style.transform = 'translate(-50%, -50%)';
    }

    setTimeout(() => document.addEventListener('click', outsideClickHandler, true), 0);
    inputEl.focus();
}

// --- Bubble role picker ---

function showBubbleRolePicker(btn, agentName) {
    // Close any existing picker and reset z-index on its parent message
    document.querySelectorAll('.bubble-role-picker').forEach(p => {
        const msg = p.closest('.message');
        if (msg) msg.style.zIndex = '';
        p.remove();
    });

    const currentRole = (_agentRoles[agentName] || '').toLowerCase();
    const picker = document.createElement('div');
    picker.className = 'bubble-role-picker';
    const closePicker = () => { if (msgEl) msgEl.style.zIndex = ''; picker.remove(); };

    // None chip
    const noneChip = document.createElement('button');
    noneChip.className = 'role-preset-chip' + (!currentRole ? ' active' : '');
    noneChip.textContent = i18n.t('None');
    noneChip.addEventListener('click', () => { _setRole(agentName, ''); closePicker(); });
    picker.appendChild(noneChip);

    for (const preset of ROLE_PRESETS) {
        const chip = document.createElement('button');
        chip.className = 'role-preset-chip' + (currentRole === preset.label.toLowerCase() ? ' active' : '');
        chip.textContent = `${preset.emoji} ${i18n.t(preset.label)}`;
        chip.addEventListener('click', () => { _setRole(agentName, preset.label); closePicker(); });
        picker.appendChild(chip);
    }

    // Saved custom roles
    for (const r of (window.customRoles || [])) {
        if (!r || ROLE_PRESETS.some(p => p.label.toLowerCase() === r.toLowerCase())) continue;
        const chip = document.createElement('button');
        chip.className = 'role-preset-chip' + (currentRole === r.toLowerCase() ? ' active' : '');
        chip.textContent = r;
        chip.addEventListener('click', () => { _setRole(agentName, r); closePicker(); });
        picker.appendChild(chip);
    }

    // Custom text input
    const customRow = document.createElement('div');
    customRow.className = 'bubble-role-custom';
    const customInput = document.createElement('input');
    customInput.type = 'text';
    customInput.className = 'bubble-role-input';
    customInput.placeholder = i18n.t('Custom...');
    customInput.maxLength = 20;
    customInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            const val = customInput.value.trim();
            if (val) { _setRole(agentName, val); closePicker(); }
            e.preventDefault();
        }
        if (e.key === 'Escape') { closePicker(); }
    });
    customRow.appendChild(customInput);
    picker.appendChild(customRow);

    // Place inside the chat-bubble, positioned below the clicked button
    const bubble = btn.closest('.chat-bubble');
    const msgEl = btn.closest('.message');
    if (msgEl) msgEl.style.zIndex = '50';
    bubble.appendChild(picker);

    // Position picker below the button that was clicked
    requestAnimationFrame(() => {
        const btnRect = btn.getBoundingClientRect();
        const bubbleRect = bubble.getBoundingClientRect();
        picker.style.top = (btnRect.bottom - bubbleRect.top + 4) + 'px';
        picker.style.left = (btnRect.left - bubbleRect.left) + 'px';
        picker.style.right = 'auto';

        // Flip upward if picker would overflow below the footer/viewport
        const pickerRect = picker.getBoundingClientRect();
        const footerEl = document.querySelector('footer');
        const maxBottom = footerEl ? footerEl.getBoundingClientRect().top : window.innerHeight - 20;
        if (pickerRect.bottom > maxBottom) {
            picker.style.top = 'auto';
            picker.style.bottom = (bubbleRect.bottom - btnRect.top + 4) + 'px';
        }
        // Nudge left if overflowing right edge
        if (pickerRect.right > window.innerWidth - 10) {
            picker.style.left = 'auto';
            picker.style.right = '0';
        }
    });

    // Close on outside click (next tick to avoid catching the current click)
    setTimeout(() => {
        const closeHandler = (e) => {
            if (!picker.contains(e.target)) {
                closePicker();
                document.removeEventListener('click', closeHandler, true);
            }
        };
        document.addEventListener('click', closeHandler, true);
    }, 0);
}

function _syncBubbleRolePills(agentName) {
    const role = String(_agentRoles[agentName] || '').trim();
    const pillText = roleLabel(role) || i18n.t('choose a role');
    document.querySelectorAll('.message').forEach(msg => {
        const senderEl = msg.querySelector('.msg-sender');
        const btn = msg.querySelector('.bubble-role');
        if (!btn || !senderEl || senderEl.textContent !== agentName) return;
        btn.textContent = pillText;
        btn.title = roleLabel(role) || i18n.t('Set role');
        btn.classList.toggle('has-role', !!role);
    });
}

function _setRole(agentName, role) {
    fetch(`/api/roles/${agentName}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': SESSION_TOKEN },
        body: JSON.stringify({ role }),
    });
    // Optimistic update
    _agentRoles[agentName] = role;
    _syncBubbleRolePills(agentName);
    // If custom role (not in presets), auto-save it
    if (role && !ROLE_PRESETS.some(p => p.label.toLowerCase() === role.toLowerCase())) {
        _addCustomRole(role);
    }
}

function _addCustomRole(role) {
    const list = window.customRoles || [];
    const lower = role.trim().toLowerCase();
    if (list.some(r => r.toLowerCase() === lower)) return;
    const updated = [...list, role.trim()].slice(-20);
    window.customRoles = updated;
    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'update_settings', data: { custom_roles: updated } }));
    }
}

function _deleteCustomRole(role) {
    const lower = role.trim().toLowerCase();
    const updated = (window.customRoles || []).filter(r => r.toLowerCase() !== lower);
    window.customRoles = updated;
    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'update_settings', data: { custom_roles: updated } }));
    }
    // Unassign from any agents currently using this role
    for (const [agentName, agentRole] of Object.entries(_agentRoles)) {
        if (agentRole && agentRole.toLowerCase() === lower) {
            _setRole(agentName, '');
        }
    }
}

// --- Status ---

const _agentRoles = {};  // name → role string

function fetchRoles() {
    fetch('/api/roles').then(r => r.json()).then(roles => {
        Object.assign(_agentRoles, roles);
        for (const name of Object.keys(roles || {})) {
            _syncBubbleRolePills(name);
        }
    }).catch(() => {});
}

function roleLabel(role) {
    return ROLE_PRESETS.some(p => p.label === role) ? i18n.t(role) : role;
}

const _ROLE_EMOJI = {
    'planner': '📋', 'builder': '🔨', 'reviewer': '🔍', 'researcher': '🔬',
    'chaos gremlin': '😈', 'red team': '🛡️', 'roast': '🔥', 'hype': '🎉',
};

function updateStatus(data) {
    for (const [name, info] of Object.entries(data)) {
        if (name === 'paused') continue;
        const pill = document.getElementById(`status-${name}`);
        if (!pill) continue;

        pill.classList.remove('available', 'working', 'offline');
        // Pending pills keep their pending animation (set in buildStatusPills)
        if (!pill.classList.contains('pending')) {
            if (info.busy && info.available) {
                pill.classList.add('working');
            } else if (info.available) {
                pill.classList.add('available');
            } else {
                pill.classList.add('offline');
            }
        }

        // Keep agent color in sync
        if (info.color) pill.style.setProperty('--agent-color', info.color);

        // Track role (displayed on bubbles, not on pill)
        if (info.role !== undefined) {
            _agentRoles[name] = info.role;
            _syncBubbleRolePills(name);
        }
    }
}

function updateTyping(agent, active) {
    const indicator = document.getElementById('typing-indicator');
    if (active) {
        indicator.querySelector('.typing-name').textContent = agent;
        indicator.classList.remove('hidden');
        if (autoScroll) scrollToBottom();
    } else {
        indicator.classList.add('hidden');
    }
}

// --- Settings ---

let pendingChannelSwitch = null;

function applySettings(data) {
    if (data.title) {
        document.getElementById('room-title').textContent = data.title;
        // Tab title carries both names, so several servers are distinguishable
        document.title = data.subtitle ? data.title + ' - ' + data.subtitle : data.title;
    }
    if (data.subtitle !== undefined) {
        const subEl = document.getElementById('room-subtitle');
        if (subEl) subEl.textContent = data.subtitle;
        const subInput = document.getElementById('setting-subtitle');
        if (subInput) subInput.value = data.subtitle;
    }
    if (data.username) {
        username = data.username;
        document.getElementById('sender-label').textContent = username;
        document.getElementById('setting-username').value = username;
    }
    if (data.font) {
        document.body.classList.remove('font-mono', 'font-serif', 'font-sans');
        document.body.classList.add('font-' + data.font);
        document.getElementById('setting-font').value = data.font;
    }
    if (data.max_agent_hops !== undefined) {
        document.getElementById('setting-hops').value = data.max_agent_hops;
    }
    if (data.history_limit !== undefined) {
        document.getElementById('setting-history').value = String(data.history_limit);
    }
    if (data.contrast) {
        document.body.classList.toggle('high-contrast', data.contrast === 'high');
        document.getElementById('setting-contrast').value = data.contrast;
    }
    if (data.rules_refresh_interval !== undefined) {
        document.getElementById('setting-rules-refresh').value = String(data.rules_refresh_interval);
    }
    if (Array.isArray(data.custom_roles)) {
        window.customRoles = data.custom_roles;
    }
    if (data.channels && Array.isArray(data.channels)) {
        channelList = data.channels;
        window.archivedChannels = data.archived_channels || [];
        // If active channel was deleted, switch to general
        if (!channelList.includes(activeChannel)) {
            activeChannel = 'general';
            window._onChannelSwitchMentions?.(null, 'general');
            localStorage.setItem('agentchattr-channel', 'general');
            Store.set('activeChannel', 'general');
            filterMessagesByChannel();
        }
        renderChannelTabs();

        if (pendingChannelSwitch && channelList.includes(pendingChannelSwitch)) {
            const name = pendingChannelSwitch;
            pendingChannelSwitch = null;
            switchChannel(name);
        }
    }
}

function toggleSettings() {
    const bar = document.getElementById('settings-bar');
    bar.classList.toggle('hidden');
    document.getElementById('settings-toggle').classList.toggle('active', !bar.classList.contains('hidden'));
    if (!bar.classList.contains('hidden')) {
        document.getElementById('setting-username').focus();
    }
}

function _clearClearChatConfirm() {
    const btn = document.getElementById('clear-chat-btn');
    const confirmEl = document.getElementById('clear-chat-confirm');
    if (confirmEl) confirmEl.remove();
    if (btn) {
        btn.textContent = i18n.t('Clear Chat');
        btn.classList.remove('confirming');
    }
    document.removeEventListener('click', _clearChatOutsideClick, true);
}

function _clearChatOutsideClick(e) {
    const btn = document.getElementById('clear-chat-btn');
    const confirmEl = document.getElementById('clear-chat-confirm');
    if (!btn || !confirmEl) return;
    if (!btn.contains(e.target) && !confirmEl.contains(e.target)) {
        _clearClearChatConfirm();
    }
}

function clearChat() {
    const btn = document.getElementById('clear-chat-btn');
    if (!btn) return;

    // Second click -> execute. First click -> inline confirm, matching the
    // End Session pattern elsewhere.
    if (btn.classList.contains('confirming')) {
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'message', text: '/clear', sender: username, channel: activeChannel }));
        }
        _clearClearChatConfirm();
        document.getElementById('settings-bar').classList.add('hidden');
        return;
    }

    btn.textContent = i18n.t('Clear Chat?');
    btn.classList.add('confirming');

    const confirmWrap = document.createElement('span');
    confirmWrap.id = 'clear-chat-confirm';
    confirmWrap.className = 'session-inline-confirm';
    confirmWrap.innerHTML = `
        <button class="session-inline-confirm-yes ch-confirm-yes" title="${i18n.t('Confirm clear chat')}">
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="M3 8.5l3.5 3.5 6.5-7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <button class="session-inline-confirm-no ch-confirm-no" title="${i18n.t('Cancel')}">
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
        </button>
    `;
    btn.parentElement.insertBefore(confirmWrap, btn);

    confirmWrap.querySelector('.ch-confirm-yes').onclick = (e) => {
        e.stopPropagation();
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'message', text: '/clear', sender: username, channel: activeChannel }));
        }
        _clearClearChatConfirm();
        document.getElementById('settings-bar').classList.add('hidden');
    };
    confirmWrap.querySelector('.ch-confirm-no').onclick = (e) => {
        e.stopPropagation();
        _clearClearChatConfirm();
    };

    setTimeout(() => document.addEventListener('click', _clearChatOutsideClick, true), 0);
}

function saveSettings() {
    const newUsername = document.getElementById('setting-username').value.trim();
    const newSubtitle = document.getElementById('setting-subtitle').value.trim();
    const newFont = document.getElementById('setting-font').value;
    const newHops = document.getElementById('setting-hops').value;
    const histVal = document.getElementById('setting-history').value;
    const newHistory = histVal === 'all' ? 'all' : (parseInt(histVal) || 50);
    const newContrast = document.getElementById('setting-contrast').value;
    const newRulesRefresh = document.getElementById('setting-rules-refresh').value;

    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
            type: 'update_settings',
            data: {
                username: newUsername || 'user',
                subtitle: newSubtitle,
                font: newFont,
                max_agent_hops: Number.isFinite(parseInt(newHops)) ? parseInt(newHops) : 4,
                history_limit: newHistory,
                contrast: newContrast,
                rules_refresh_interval: parseInt(newRulesRefresh) || 0,
            }
        }));
    }
}

function setupSettingsKeys() {
    // Auto-save on blur/Enter for text/number fields
    for (const id of ['setting-username', 'setting-subtitle', 'setting-hops']) {
        const el = document.getElementById(id);
        el.addEventListener('blur', () => saveSettings());
        el.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                el.blur();
            }
            if (e.key === 'Escape') {
                toggleSettings();
            }
        });
    }

    // Auto-save on change for selects, escape to close
    for (const id of ['setting-font', 'setting-history', 'setting-contrast', 'setting-rules-refresh']) {
        const el = document.getElementById(id);
        el.addEventListener('change', () => {
            // Apply contrast immediately (don't wait for server round-trip)
            if (id === 'setting-contrast') {
                document.body.classList.toggle('high-contrast', el.value === 'high');
            }
            saveSettings();
        });
        el.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                toggleSettings();
            }
        });
    }
}

// --- Toast notifications ---

function showToast(message, type = 'info') {
    const toast = document.createElement('div');
    toast.className = `toast toast--${type}`;
    toast.textContent = message;
    document.body.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add('toast--visible'));
    setTimeout(() => {
        toast.classList.remove('toast--visible');
        setTimeout(() => toast.remove(), 300);
    }, 4000);
}

// --- Export / Import ---

async function exportHistory() {
    try {
        const resp = await fetch('/api/export', {
            headers: { 'X-Session-Token': SESSION_TOKEN },
        });
        if (!resp.ok) {
            const err = await resp.json().catch(() => ({}));
            showToast(err.error || i18n.t('Export failed'), 'error');
            return;
        }
        const blob = await resp.blob();
        const disposition = resp.headers.get('Content-Disposition') || '';
        const match = disposition.match(/filename="(.+?)"/);
        const filename = match ? match[1] : 'agentchattr-export.zip';
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        a.click();
        URL.revokeObjectURL(a.href);
        const counts = [];
        // Parse counts from manifest if possible, or just show success
        showToast(i18n.t('History exported'), 'success');
    } catch (e) {
        showToast(i18n.t('Export failed:') + ' ' + e.message, 'error');
    }
}

async function importHistory(input) {
    const file = input.files[0];
    if (!file) return;
    input.value = ''; // Reset so same file can be picked again
    const btn = document.getElementById('import-history-btn');
    const origText = btn.textContent;
    btn.textContent = i18n.t('Importing...');
    btn.disabled = true;
    try {
        const formData = new FormData();
        formData.append('file', file);
        const resp = await fetch('/api/import', {
            method: 'POST',
            headers: { 'X-Session-Token': SESSION_TOKEN },
            body: formData,
        });
        const data = await resp.json();
        if (!resp.ok || !data.ok) {
            showToast(data.error || i18n.t('Import failed'), 'error');
            return;
        }
        // Build result message
        const parts = [];
        const s = data.sections || {};
        if (s.messages) parts.push(`${s.messages.created} ${i18n.t('messages')}`);
        if (s.jobs) parts.push(`${s.jobs.created} ${i18n.t('jobs')}`);
        if (s.rules) parts.push(`${s.rules.created} ${i18n.t('rules')}`);
        if (s.summaries) parts.push(`${s.summaries.created + (s.summaries.updated || 0)} ${i18n.t('summaries')}`);
        const dupes = (s.messages?.duplicates || 0) + (s.jobs?.duplicates || 0) + (s.rules?.duplicates || 0);
        let msg = i18n.t('Imported') + ' ' + parts.join(', ');
        if (dupes > 0) msg += ` (${dupes} ${i18n.t('duplicates skipped)')}`;
        if (data.warnings && data.warnings.length > 0) {
            msg += `. ${data.warnings.length} ${i18n.t('warning(s)')}`;
        }
        showToast(msg, 'success');
    } catch (e) {
        showToast(i18n.t('Import failed:') + ' ' + e.message, 'error');
    } finally {
        btn.textContent = origText;
        btn.disabled = false;
    }
}

// --- Keyboard shortcuts ---

function setupKeyboardShortcuts() {
    document.addEventListener('keydown', (e) => {
        const modal = document.getElementById('image-modal');
        const modalOpen = modal && !modal.classList.contains('hidden');

        if (e.key === 'Escape') {
            const nameModal = document.getElementById('agent-name-modal');
            if (nameModal && !nameModal.classList.contains('hidden')) { _closeAgentNameModal(); return; }
            const convertModal = document.getElementById('convert-job-modal');
            if (convertModal && !convertModal.classList.contains('hidden')) { closeConvertJobModal(); return; }
            const deleteJobModal = document.getElementById('delete-job-modal');
            if (deleteJobModal && !deleteJobModal.classList.contains('hidden')) { closeDeleteJobModal(); return; }
            if (modalOpen) { closeImageModal(); return; }
            if (replyingTo) { cancelReply(); }
        }
        if (modalOpen && e.key === 'ArrowLeft') { e.preventDefault(); modalPrev(e); }
        if (modalOpen && e.key === 'ArrowRight') { e.preventDefault(); modalNext(e); }

    });
}

// --- Slash command menu ---

function showSlashHint(text) {
    const input = document.getElementById('input');
    if (!input) return;
    const original = input.placeholder;
    input.placeholder = text;
    input.classList.add('slash-hint-active');
    setTimeout(() => {
        input.placeholder = original;
        input.classList.remove('slash-hint-active');
    }, 3000);
}

const SLASH_COMMANDS = [
    { cmd: '/artchallenge', desc: i18n.t('SVG art challenge — all agents create artwork (optional theme)'), broadcast: true },
    { cmd: '/hatmaking', desc: i18n.t('All agents design a hat to wear on their avatar'), broadcast: true },
    { cmd: '/roastreview', desc: i18n.t('Get all agents to review and roast each other\'s work'), broadcast: true },
    { cmd: '/poetry haiku', desc: i18n.t('Agents write a haiku about the codebase'), broadcast: true },
    { cmd: '/poetry limerick', desc: i18n.t('Agents write a limerick about the codebase'), broadcast: true },
    { cmd: '/poetry sonnet', desc: i18n.t('Agents write a sonnet about the codebase'), broadcast: true },
    { cmd: '/summary', desc: i18n.t('Summarize recent messages — tag an agent (e.g. /summary @claude)'), broadcast: false, needsMention: true },
    { cmd: '/summarise', desc: i18n.t('Summarize recent messages — tag an agent (e.g. /summarise @claude)'), broadcast: false, needsMention: true, hidden: true },
    { cmd: '/continue', desc: i18n.t('Resume after loop guard pauses'), broadcast: false },
    { cmd: '/clear', desc: i18n.t('Clear messages in current channel'), broadcast: false },
];

let slashMenuIndex = 0;
let slashMenuVisible = false;
let mentionMenuIndex = 0;
let mentionMenuVisible = false;
let mentionMenuStart = -1;  // cursor position of the '@'

function updateSlashMenu(text) {
    const menu = document.getElementById('slash-menu');
    const direct = directCommand(text);
    if (direct) {
        menu.innerHTML = `<div class="slash-item slash-note"><span class="slash-cmd">${escapeHtml(direct.shown)}</span><span class="slash-desc">${escapeHtml(direct.note)}</span></div>`;
        menu.classList.remove('hidden');
        slashMenuVisible = false;  // nothing to pick: Enter sends
        return;
    }
    if (!text.startsWith('/') || text.includes(' ') && !text.startsWith('/poetry')) {
        menu.classList.add('hidden');
        slashMenuVisible = false;
        return;
    }

    const query = text.toLowerCase();
    const matches = SLASH_COMMANDS.filter(c => !c.hidden && c.cmd.startsWith(query));

    if (matches.length === 0 || (matches.length === 1 && matches[0].cmd === query)) {
        menu.classList.add('hidden');
        slashMenuVisible = false;
        return;
    }

    menu.innerHTML = '';
    slashMenuIndex = Math.min(slashMenuIndex, matches.length - 1);

    matches.forEach((item, i) => {
        const row = document.createElement('div');
        row.className = 'slash-item' + (i === slashMenuIndex ? ' active' : '');
        row.innerHTML = `<span class="slash-cmd">${escapeHtml(item.cmd)}</span><span class="slash-desc">${escapeHtml(item.desc)}</span>`;
        row.addEventListener('mousedown', (e) => {
            e.preventDefault();
            selectSlashCommand(item.cmd);
        });
        row.addEventListener('mouseenter', () => {
            slashMenuIndex = i;
            menu.querySelectorAll('.slash-item').forEach((el, j) => el.classList.toggle('active', j === i));
        });
        menu.appendChild(row);
    });

    menu.classList.remove('hidden');
    slashMenuVisible = true;
}

function selectSlashCommand(cmd) {
    const input = document.getElementById('input');
    input.value = cmd;
    restartVoiceAfterEdit();
    input.focus();
    document.getElementById('slash-menu').classList.add('hidden');
    slashMenuVisible = false;
}

// --- Mention autocomplete ---

function getMentionCandidates() {
    // Build list: registered agents + "all agents" + username (self) + known humans
    const candidates = [];
    for (const [name, cfg] of Object.entries(agentConfig)) {
        if (cfg.state === 'pending') continue;
        candidates.push({ name, label: cfg.label || name, color: cfg.color });
    }
    candidates.push({ name: 'all agents', label: i18n.t('all agents'), color: 'var(--accent)' });
    return candidates;
}

function updateMentionMenu() {
    const menu = document.getElementById('mention-menu');
    const input = document.getElementById('input');
    const text = input.value;
    const cursor = input.selectionStart;

    // Don't show if slash menu is active
    if (slashMenuVisible) {
        menu.classList.add('hidden');
        mentionMenuVisible = false;
        return;
    }

    // Find the '@' before cursor that starts this mention
    let atPos = -1;
    for (let i = cursor - 1; i >= 0; i--) {
        if (text[i] === '@') { atPos = i; break; }
        // Allow spaces if we are still matching a multi-word label like "all agents"
        if (!/[\w\-\s]/.test(text[i])) break;
        // Optimization: don't look back more than 30 chars
        if (cursor - i > 30) break;
    }

    if (atPos < 0 || (atPos > 0 && /\w/.test(text[atPos - 1]))) {
        // No @ found, or @ is mid-word (e.g. email)
        menu.classList.add('hidden');
        mentionMenuVisible = false;
        return;
    }

    const query = text.slice(atPos + 1, cursor).toLowerCase();
    mentionMenuStart = atPos;

    const candidates = getMentionCandidates();
    const matches = candidates.filter(c =>
        c.name.toLowerCase().includes(query) || c.label.toLowerCase().includes(query)
    );

    if (matches.length === 0) {
        menu.classList.add('hidden');
        mentionMenuVisible = false;
        return;
    }

    menu.innerHTML = '';
    mentionMenuIndex = Math.min(mentionMenuIndex, matches.length - 1);

    matches.forEach((item, i) => {
        const row = document.createElement('div');
        row.className = 'mention-item' + (i === mentionMenuIndex ? ' active' : '');
        row.dataset.name = item.name;
        row.innerHTML = `<span class="mention-dot" style="background: ${item.color}"></span><span class="mention-name">${escapeHtml(item.label)}</span>`;
        row.addEventListener('mousedown', (e) => {
            e.preventDefault();
            selectMention(item.name);
        });
        row.addEventListener('mouseenter', () => {
            mentionMenuIndex = i;
            menu.querySelectorAll('.mention-item').forEach((el, j) => el.classList.toggle('active', j === i));
        });
        menu.appendChild(row);
    });

    menu.classList.remove('hidden');
    mentionMenuVisible = true;
}

let _lastMentionedAgent = ''; // track most recent mention for auto-assignment

function selectMention(name) {
    const input = document.getElementById('input');
    _lastMentionedAgent = name; // remember for auto-assigning jobs
    const text = input.value;
    const cursor = input.selectionStart;
    // Replace from @ to cursor with @name + space
    const before = text.slice(0, mentionMenuStart);
    const after = text.slice(cursor);
    const mention = `@${name} `;
    input.value = before + mention + after;
    restartVoiceAfterEdit();
    const newPos = mentionMenuStart + mention.length;
    input.setSelectionRange(newPos, newPos);
    input.focus();
    document.getElementById('mention-menu').classList.add('hidden');
    mentionMenuVisible = false;
}

// --- Input ---

function setupInput() {
    const input = document.getElementById('input');
    setupAgentBar('agent-status');
    setupAgentBar('mention-toggles');

    input.addEventListener('keydown', (e) => {
        if (mentionMenuVisible) {
            const menu = document.getElementById('mention-menu');
            const items = menu.querySelectorAll('.mention-item');
            if (e.key === 'ArrowUp') {
                e.preventDefault();
                mentionMenuIndex = (mentionMenuIndex - 1 + items.length) % items.length;
                items.forEach((el, i) => el.classList.toggle('active', i === mentionMenuIndex));
                return;
            }
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                mentionMenuIndex = (mentionMenuIndex + 1) % items.length;
                items.forEach((el, i) => el.classList.toggle('active', i === mentionMenuIndex));
                return;
            }
            if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                e.preventDefault();
                const active = items[mentionMenuIndex];
                if (active) {
                    selectMention(active.dataset.name);
                }
                return;
            }
            if (e.key === 'Escape') {
                menu.classList.add('hidden');
                mentionMenuVisible = false;
                return;
            }
        }
        if (slashMenuVisible) {
            const menu = document.getElementById('slash-menu');
            const items = menu.querySelectorAll('.slash-item');
            if (e.key === 'ArrowUp') {
                e.preventDefault();
                slashMenuIndex = (slashMenuIndex - 1 + items.length) % items.length;
                items.forEach((el, i) => el.classList.toggle('active', i === slashMenuIndex));
                return;
            }
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                slashMenuIndex = (slashMenuIndex + 1) % items.length;
                items.forEach((el, i) => el.classList.toggle('active', i === slashMenuIndex));
                return;
            }
            if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                e.preventDefault();
                const active = items[slashMenuIndex];
                if (active) selectSlashCommand(active.querySelector('.slash-cmd').textContent);
                if (e.key === 'Enter') sendMessage();
                return;
            }
            if (e.key === 'Escape') {
                menu.classList.add('hidden');
                slashMenuVisible = false;
                return;
            }
        }
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            sendMessage();
        }
    });

    // Auto-resize + slash menu + mention menu + send button state
    function onInputChange() {
        restartVoiceAfterEdit();
        input.style.height = 'auto';
        input.style.height = Math.min(input.scrollHeight, 120) + 'px';
        updateSlashMenu(input.value);
        updateMentionMenu();
        updateSendButton();
        // Targets come from the composer, so the schedule popover's state goes
        // stale as soon as this changes. It no-ops while the popover is closed.
        updateSchedulePopoverState();
    }
    input.addEventListener('input', onInputChange);
    // Voice typing doesn't always fire 'input' — catch with additional events
    input.addEventListener('compositionend', onInputChange);
    input.addEventListener('change', onInputChange);
    // Fallback poll for speech-to-text that bypasses all events
    let _lastInputVal = '';
    setInterval(() => {
        if (input.value !== _lastInputVal) {
            _lastInputVal = input.value;
            updateSendButton();
        }
    }, 300);
    updateSendButton();
}

function updateSendButton() {
    const input = document.getElementById('input');
    const group = document.querySelector('.send-group');
    if (!input || !group) return;
    const hasContent = input.value.trim().length > 0 || pendingAttachments.length > 0;
    group.classList.toggle('inactive', !hasContent || channelUploads > 0);
    document.getElementById('send').disabled = channelUploads > 0;
}

function sendMessage() {
    const input = document.getElementById('input');
    let text = input.value.trim();

    if (channelUploads > 0 || (!text && pendingAttachments.length === 0)) return;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
        document.getElementById('attachment-status').textContent = i18n.t('Reconnecting. Your message has not been sent.');
        return;
    }

    // A command for an agent's own terminal goes to that agent only, or nowhere
    const direct = directCommand(text);
    if (direct && !direct.message) {
        updateSlashMenu(text);
        return;
    }
    if (direct) text = direct.message;

    // Prepend active mention toggles if the message doesn't already mention them
    // Skip for non-broadcast slash commands (e.g. /clear, /continue)
    let skipMentions = Boolean(direct);
    if (text.startsWith('/')) {
        const cmdWord = text.split(/\s/)[0].toLowerCase();
        const matchedCmd = SLASH_COMMANDS.find(c => c.cmd.startsWith(cmdWord) || cmdWord.startsWith(c.cmd.split(/\s/)[0]));
        if (matchedCmd && !matchedCmd.broadcast) {
            skipMentions = true;
        }
        // Commands that need an @mention — show hint and keep command in input
        if (matchedCmd && matchedCmd.needsMention && !/@\w[\w-]*/.test(text)) {
            const canonical = matchedCmd.cmd.split(/\s/)[0];  // e.g. '/summary'
            input.value = canonical + ' @';
            input.focus();
            input.setSelectionRange(input.value.length, input.value.length);
            showSlashHint(`${i18n.t('Tag an agent:')} ${canonical} @claude`);
            // Trigger mention autocomplete for the '@'
            input.dispatchEvent(new Event('input', { bubbles: true }));
            return;
        }
    }
    if (text && !skipMentions) {
        const typed = taggedAgents(text);
        if (typed.length) rememberChannelTags(activeChannel, typed);
    }
    if (activeMentions.size > 0 && text && !skipMentions) {
        // Only prepend if user didn't already @mention these agents
        const lower = text.toLowerCase();
        const missing = connectedMentions().filter(n => !lower.includes(`@${n}`));
        if (missing.length > 0) {
            text = missing.map(n => `@${n}`).join(' ') + ' ' + text;
        }
    }

    const payload = {
        type: 'message',
        text: text,
        sender: username,
        channel: activeChannel,
        attachments: pendingAttachments,
    };
    if (replyingTo) {
        payload.reply_to = replyingTo.id;
    }

    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(payload));
    }

    input.value = '';
    updateSlashMenu('');
    restartVoiceAfterEdit();
    input.style.height = 'auto';
    clearAttachments();
    cancelReply();
    updateSendButton();
    input.focus();
}

// --- File and image paste/drop ---

function setupPaste() {
    document.addEventListener('paste', async (e) => {
        const items = e.clipboardData?.items;
        if (!items) return;

        // Route to job upload if job input is focused
        const jobInput = document.getElementById('jobs-conv-input-text');
        const isJobFocused = jobInput && document.activeElement === jobInput;

        const files = Array.from(items).filter(item => item.kind === 'file')
            .map(item => item.getAsFile()).filter(Boolean);
        if (files.length) {
            e.preventDefault();
            await uploadFiles(files, isJobFocused);
        }
    });
}

function setupDragDrop() {
    const dropzone = document.getElementById('dropzone');
    let dragCount = 0;

    document.addEventListener('dragenter', (e) => {
        e.preventDefault();
        dragCount++;
        if (e.dataTransfer?.types?.includes('Files')) {
            dropzone.classList.remove('hidden');
        }
    });

    document.addEventListener('dragleave', (e) => {
        e.preventDefault();
        dragCount--;
        if (dragCount <= 0) {
            dragCount = 0;
            dropzone.classList.add('hidden');
        }
    });

    document.addEventListener('dragover', (e) => {
        e.preventDefault();
    });

    document.addEventListener('drop', async (e) => {
        e.preventDefault();
        dragCount = 0;
        dropzone.classList.add('hidden');

        const files = e.dataTransfer?.files;
        if (!files) return;

        const target = document.elementFromPoint(e.clientX, e.clientY) || e.target;
        const inJob = target.closest('#jobs-panel') &&
            !document.getElementById('jobs-conversation-view').classList.contains('hidden');
        await uploadFiles(Array.from(files), Boolean(inJob));
    });
}

async function uploadImage(file, channel = activeChannel) {
    const status = document.getElementById('attachment-status');
    if (channel !== activeChannel) return `${file.name}${i18n.t(': channel changed. Please attach the file again.')}`;
    channelUploads++;
    updateSendButton();
    status.textContent = `${i18n.t('Uploading')} ${file.name}…`;
    try {
        const data = await uploadAttachment(file);
        if (channel !== activeChannel) throw new Error(i18n.t('Channel changed. Please attach the file again.'));
        pendingAttachments.push(data);
        renderAttachments();
        status.textContent = '';
    } catch (error) {
        status.textContent = `${file.name}: ${error.message}`;
        return status.textContent;
    } finally {
        channelUploads--;
        updateSendButton();
    }
}

function renderAttachments() {
    const container = document.getElementById('attachments');
    container.innerHTML = '';

    pendingAttachments.forEach((att, i) => {
        container.appendChild(createAttachmentPreview(att, () => removeAttachment(i)));
    });
    repositionScrollAnchor();
    updateSendButton();
}

function removeAttachment(index) {
    pendingAttachments.splice(index, 1);
    renderAttachments();
}

function clearAttachments() {
    pendingAttachments = [];
    document.getElementById('attachments').innerHTML = '';
    repositionScrollAnchor();
}

// --- Scroll tracking ---

function setupScroll() {
    const timeline = document.getElementById('timeline');
    const messages = document.getElementById('messages');

    timeline.addEventListener('wheel', (event) => {
        if (event.deltaY < 0) autoScroll = false;
    }, { passive: true });

    timeline.addEventListener('scroll', () => {
        const distFromBottom = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight;
        autoScroll = distFromBottom < 60;

        if (autoScroll) {
            unreadCount = 0;
        }
        updateScrollAnchor();
        dayFloatOnScroll();
        if (timeline.scrollTop < 800) loadOlderMessages(activeChannel);
    });

    // Keep pinned to bottom when content changes (e.g. images load)
    const resizeObserver = new ResizeObserver(() => {
        if (autoScroll && !historyLoading) {
            scrollToBottom();
        }
    });
    resizeObserver.observe(messages);

    // Reposition scroll-anchor when window resizes or sidebars toggle
    window.addEventListener('resize', repositionScrollAnchor);
    const contentArea = document.querySelector('.content-area');
    if (contentArea) {
        new ResizeObserver(repositionScrollAnchor).observe(contentArea);
    }

    // Support button label collapses via CSS overflow (grid column shrinks naturally).
    // No JS measurement needed.
}

// --- Reply ---

function copyMessage(msgId, event) {
    if (event) event.stopPropagation();
    const el = document.querySelector(`.message[data-id="${msgId}"]`);
    if (!el) return;
    const msgText = el.querySelector('.msg-text');
    const html = msgText?.innerHTML || '';
    const markdown = el.dataset.rawText || msgText?.innerText || '';
    const done = () => {
        const btn = el.querySelector('.bubble-copy');
        if (btn) {
            btn.classList.add('copied');
            setTimeout(() => btn.classList.remove('copied'), 1500);
        }
    };
    // Rich HTML + raw markdown — rich editors get HTML, code/markdown editors get source
    if (navigator.clipboard.write) {
        navigator.clipboard.write([new ClipboardItem({
            'text/html': new Blob([html], {type: 'text/html'}),
            'text/plain': new Blob([markdown], {type: 'text/plain'}),
        })]).then(done);
    } else {
        navigator.clipboard.writeText(markdown).then(done);
    }
}

function startReply(msgId, event) {
    if (event) event.stopPropagation();
    const el = document.querySelector(`.message[data-id="${msgId}"]`);
    if (!el) return;
    const sender = el.querySelector('.msg-sender')?.textContent?.trim() || '?';
    const text = el.dataset.rawText || el.querySelector('.msg-text')?.textContent || '';
    replyingTo = { id: msgId, sender, text };
    renderReplyPreview();

    // Auto-activate mention chip for the replied-to sender, deactivate others
    const resolved = resolveAgent(sender.toLowerCase());
    if (resolved) {
        for (const btn of document.querySelectorAll('.mention-toggle')) {
            const agent = btn.dataset.agent;
            if (agent === resolved) {
                activeMentions.add(agent);
                btn.classList.add('active');
            } else {
                activeMentions.delete(agent);
                btn.classList.remove('active');
            }
        }
    }

    document.getElementById('input').focus();
}

function renderReplyPreview() {
    let container = document.getElementById('reply-preview');
    if (!replyingTo) {
        if (container) container.remove();
        return;
    }
    if (!container) {
        container = document.createElement('div');
        container.id = 'reply-preview';
        const inputRow = document.getElementById('input-row');
        inputRow.parentNode.insertBefore(container, inputRow);
    }
    const truncated = replyingTo.text.length > 100 ? replyingTo.text.slice(0, 100) + '...' : replyingTo.text;
    const color = getColor(replyingTo.sender);
    container.innerHTML = `<span class="reply-preview-label">${i18n.t('replying to')}</span> <span style="color: ${color}; font-weight: 600">${escapeHtml(replyingTo.sender)}</span>: ${escapeHtml(truncated)} <button class="dismiss-btn reply-cancel" onclick="cancelReply()">&times;</button>`;
}

function cancelReply() {
    replyingTo = null;
    const el = document.getElementById('reply-preview');
    if (el) el.remove();
}

async function scrollToMessage(msgId) {
    const find = () => document.querySelector(`.message[data-id="${msgId}"]`);
    let el = find();
    // Older than what is loaded: load earlier pages of this channel until it shows up.
    for (let i = 0; !el && i < 60; i++) {
        if (!(await loadOlderMessages(activeChannel, true))) break;
        el = find();
    }
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('highlight');
    setTimeout(() => el.classList.remove('highlight'), 1500);
}

// --- Todos ---

function todoStatusLabel(status) {
    if (!status) return i18n.t('pin');
    if (status === 'todo') return i18n.t('done?');
    return i18n.t('unpin');
}

function todoCycle(msgId) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const status = todos[msgId] || null;
    if (!status) {
        ws.send(JSON.stringify({ type: 'todo_add', id: msgId }));
    } else if (status === 'todo') {
        ws.send(JSON.stringify({ type: 'todo_toggle', id: msgId }));
    } else {
        // done → remove
        ws.send(JSON.stringify({ type: 'todo_remove', id: msgId }));
    }
}

function todoAdd(msgId) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: 'todo_add', id: msgId }));
}

function todoToggle(msgId) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: 'todo_toggle', id: msgId }));
}

function todoRemove(msgId) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: 'todo_remove', id: msgId }));
}

function updateTodoState(msgId, status) {
    const el = document.querySelector(`.message[data-id="${msgId}"]`);
    if (!el) return;

    el.classList.remove('msg-todo', 'msg-todo-todo', 'msg-todo-done');

    if (status === 'todo') {
        el.classList.add('msg-todo', 'msg-todo-todo');
    } else if (status === 'done') {
        el.classList.add('msg-todo', 'msg-todo-done');
    }

    const hint = el.querySelector('.todo-hint');
    if (hint) hint.textContent = todoStatusLabel(status);

    // Update panel if open
    const panel = document.getElementById('pins-panel');
    if (!panel.classList.contains('hidden')) renderTodosPanel();
}

// --- Delete mode ---

let deleteMode = false;
let deleteSelected = new Set();
let deleteDragging = false;

function deleteClick(msgId, event) {
    event.stopPropagation();
    enterDeleteMode(msgId);
}

function enterDeleteMode(initialId) {
    if (deleteMode) return;
    deleteMode = true;
    deleteSelected.clear();
    if (initialId != null) deleteSelected.add(initialId);

    // Add delete-mode class — children transform right (no layout reflow)
    document.getElementById('messages').classList.add('delete-mode');

    // Add radio circles to all messages (not joins)
    document.querySelectorAll('.message[data-id]').forEach(el => {
        if (el.classList.contains('join-msg') || el.classList.contains('summary-msg')) return;
        // system-msg is excluded UNLESS it's a deletable subtype (banners, breadcrumbs, drafts)
        if (el.classList.contains('system-msg')
            && !el.classList.contains('session-banner')
            && !el.classList.contains('session-draft-card')
            && !el.classList.contains('job-breadcrumb')) return;
        const id = parseInt(el.dataset.id);
        const circle = document.createElement('div');
        circle.className = 'delete-radio' + (deleteSelected.has(id) ? ' selected' : '');
        circle.addEventListener('mousedown', (e) => {
            e.preventDefault();
            toggleDeleteSelect(id);
            deleteDragging = true;
        });
        circle.addEventListener('mouseenter', () => {
            if (deleteDragging) toggleDeleteSelect(id, true);
        });
        el.prepend(circle);
    });

    // Add radio circles to collapsed job-groups (selects all children)
    document.querySelectorAll('.job-group').forEach(group => {
        const ids = [...group.querySelectorAll('.job-breadcrumb[data-id]')].map(el => parseInt(el.dataset.id));
        if (ids.length === 0) return;
        const circle = document.createElement('div');
        circle.className = 'delete-radio';
        circle.addEventListener('mousedown', (e) => {
            e.preventDefault();
            const allSelected = ids.every(id => deleteSelected.has(id));
            ids.forEach(id => {
                if (allSelected) deleteSelected.delete(id); else deleteSelected.add(id);
                const child = group.querySelector(`.job-breadcrumb[data-id="${id}"] .delete-radio`);
                if (child) child.classList.toggle('selected', !allSelected);
            });
            circle.classList.toggle('selected', !allSelected);
            updateDeleteBar();
            deleteDragging = true;
        });
        circle.addEventListener('mouseenter', () => {
            if (deleteDragging) {
                ids.forEach(id => deleteSelected.add(id));
                circle.classList.add('selected');
                updateDeleteBar();
            }
        });
        group.prepend(circle);
    });

    // Show floating delete bar
    showDeleteBar();
    updateDeleteBar();
    repositionScrollAnchor();
}

function toggleDeleteSelect(id, dragForceSelect) {
    const el = document.querySelector(`.message[data-id="${id}"]`);
    if (!el) return;
    const circle = el.querySelector('.delete-radio');

    if (dragForceSelect) {
        deleteSelected.add(id);
        if (circle) circle.classList.add('selected');
    } else {
        if (deleteSelected.has(id)) {
            deleteSelected.delete(id);
            if (circle) circle.classList.remove('selected');
        } else {
            deleteSelected.add(id);
            if (circle) circle.classList.add('selected');
        }
    }
    updateDeleteBar();
}

function showDeleteBar() {
    let bar = document.getElementById('delete-bar');
    if (!bar) {
        bar = document.createElement('div');
        bar.id = 'delete-bar';
        bar.innerHTML = `<button class="delete-bar-cancel" onclick="exitDeleteMode()">${i18n.t('Cancel')}</button><span class="delete-bar-count"></span><button class="delete-bar-confirm" onclick="confirmDelete()">${i18n.t('Delete')}</button>`;
        const footer = document.querySelector('footer');
        footer.parentNode.insertBefore(bar, footer);
    }
    bar.classList.remove('hidden');
}

function updateDeleteBar() {
    const count = deleteSelected.size;
    const span = document.querySelector('.delete-bar-count');
    if (span) span.textContent = count > 0 ? `${count} ${i18n.t('selected')}` : i18n.t('Select messages');
    const btn = document.querySelector('.delete-bar-confirm');
    if (btn) {
        btn.textContent = count > 0 ? `${i18n.t('Delete (')}${count})` : i18n.t('Delete');
        btn.disabled = count === 0;
    }
}

function confirmDelete() {
    if (!ws || deleteSelected.size === 0) return;
    ws.send(JSON.stringify({ type: 'delete', ids: [...deleteSelected] }));
    exitDeleteMode();
}

function exitDeleteMode() {
    deleteMode = false;
    deleteSelected.clear();
    deleteDragging = false;

    // Remove delete-mode — children transform back (no layout reflow)
    document.getElementById('messages').classList.remove('delete-mode');

    // Collapse bar
    const bar = document.getElementById('delete-bar');
    if (bar) {
        bar.classList.add('hidden');
    }

    // Fade out radios then remove
    document.querySelectorAll('.delete-radio').forEach(el => {
        el.style.opacity = '0';
        el.style.transition = 'opacity 0.2s';
        setTimeout(() => el.remove(), 200);
    });

    repositionScrollAnchor();
}

// Auto-scroll while dragging near edges
let deleteScrollInterval = null;
document.addEventListener('mousemove', (e) => {
    if (!deleteDragging) return;
    const timeline = document.getElementById('timeline');
    const rect = timeline.getBoundingClientRect();
    const edgeZone = 60;

    if (e.clientY < rect.top + edgeZone) {
        // Near top — scroll up
        if (!deleteScrollInterval) {
            deleteScrollInterval = setInterval(() => timeline.scrollTop -= 8, 16);
        }
    } else if (e.clientY > rect.bottom - edgeZone) {
        // Near bottom — scroll down
        if (!deleteScrollInterval) {
            deleteScrollInterval = setInterval(() => timeline.scrollTop += 8, 16);
        }
    } else if (deleteScrollInterval) {
        clearInterval(deleteScrollInterval);
        deleteScrollInterval = null;
    }
});

// Stop drag on mouseup
document.addEventListener('mouseup', () => {
    deleteDragging = false;
    if (deleteScrollInterval) {
        clearInterval(deleteScrollInterval);
        deleteScrollInterval = null;
    }
});
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && deleteMode) exitDeleteMode();
});

function handleDeleteBroadcast(ids) {
    for (const id of ids) {
        const el = document.querySelector(`.message[data-id="${id}"]`);
        if (el) el.remove();
        // Clean from todos
        delete todos[id];
    }
    // Refresh todos panel if open
    const panel = document.getElementById('pins-panel');
    if (panel && !panel.classList.contains('hidden')) renderTodosPanel();
}

function togglePinsPanel() {
    _preserveScroll(() => {
        const panel = document.getElementById('pins-panel');
        panel.classList.toggle('hidden');
        document.getElementById('pins-toggle').classList.toggle('active', !panel.classList.contains('hidden'));
        if (!panel.classList.contains('hidden')) {
            renderTodosPanel();
        }
    });
}

function renderTodosPanel() {
    const list = document.getElementById('pins-list');
    list.innerHTML = '';

    const todoIds = Object.keys(todos);
    if (todoIds.length === 0) {
        list.innerHTML = `<div class="pins-empty">${i18n.t('No pinned messages')}</div>`;
        return;
    }

    // Chronological order (by message ID)
    const sorted = todoIds.map(Number).sort((a, b) => a - b);

    for (const id of sorted) {
        const el = document.querySelector(`.message[data-id="${id}"]`);
        if (!el) continue;

        const status = todos[id];
        const item = document.createElement('div');
        item.className = `todo-item ${status === 'done' ? 'todo-done' : ''}`;

        const time = el.querySelector('.msg-time')?.textContent || '';
        const sender = (el.querySelector('.msg-sender')?.textContent || '').trim();
        const text = el.querySelector('.msg-text')?.textContent || '';
        const senderColor = el.querySelector('.msg-sender')?.style.color || 'var(--text)';

        const check = status === 'done' ? '&#10003;' : '&#9675;';
        const checkClass = status === 'done' ? 'todo-check done' : 'todo-check';
        const msgChannel = el.dataset.channel || 'general';

        item.innerHTML = `<button class="${checkClass}" onclick="todoToggle(${id})">${check}</button><span class="msg-time" style="color:var(--accent);font-weight:600;margin-right:4px">#${escapeHtml(msgChannel)}</span> <span class="msg-time">${escapeHtml(time)}</span> <span class="msg-sender" style="color: ${senderColor}">${escapeHtml(sender)}</span> <span class="msg-text">${escapeHtml(text)}</span><button class="dismiss-btn danger" onclick="todoRemove(${id})" title="${i18n.t('Remove from todos')}">&times;</button>`;
        item.addEventListener('click', (e) => {
            if (e.target.closest('button')) return;
            // Cross-channel pin: switch channel if needed
            const msgChannel = el.dataset.channel || 'general';
            if (msgChannel !== activeChannel) {
                switchChannel(msgChannel);
            }
            scrollToMessage(id);
            togglePinsPanel();
        });
        list.appendChild(item);
    }
}

// --- Mention toggles ---

// Called by switchChannel (channels.js) so the sticky @-tag toggles are
// remembered per channel. Prevents carrying a tag (e.g. @codex from #bugfixing)
// into a channel where you meant to tag someone else.
window._onChannelSwitchMentions = function(oldChannel, newChannel) {
    if (oldChannel) _channelMentions[oldChannel] = [...activeMentions];
    activeMentions = new Set(_channelMentions[newChannel] || []);
    // Reflect the swapped state on the toggle buttons
    for (const btn of document.querySelectorAll('.mention-toggle')) {
        btn.classList.toggle('active', activeMentions.has(btn.dataset.agent));
    }
    markChannelPeople();
    if (typeof updateSchedulePopoverState === 'function') updateSchedulePopoverState();
};

function buildMentionToggles() {
    const container = document.getElementById('mention-toggles');
    container.innerHTML = '';

    for (const [name, cfg] of Object.entries(agentConfig)) {
        if (cfg.state === 'pending') continue;  // skip pending instances
        const btn = document.createElement('button');
        btn.className = 'mention-toggle';
        btn.dataset.agent = name;
        btn.textContent = `@${cfg.label || name}`;
        btn.title = `@${name}`;  // Tooltip: canonical name
        btn.style.setProperty('--agent-color', colorOverrides[name] || cfg.color);
        // Restore active state for mentions that survived the rebuild
        if (activeMentions.has(name)) {
            btn.classList.add('active');
        }
        btn.onclick = () => {
            if (activeMentions.has(name)) {
                activeMentions.delete(name);
                btn.classList.remove('active');
            } else {
                activeMentions.add(name);
                btn.classList.add('active');
            }
            saveChannelMentions();
            updateSchedulePopoverState();
            updateSlashMenu(document.getElementById('input').value);
        };
        container.appendChild(btn);
    }
    markChannelPeople();
}

// --- Voice typing ---

let recognition = null;
let isListening = false;
let voiceText = '';
let voiceRestartPending = false;
let voiceRestartTimer = null;

function focusComposerInput() {
    const input = document.getElementById('input');
    if (!input) return null;
    try {
        input.focus({ preventScroll: true });
    } catch (_) {
        input.focus();
    }
    return input;
}

function toggleVoice() {
    if (isListening) {
        stopVoice();
        return;
    }
    if (!('webkitSpeechRecognition' in window) && !('SpeechRecognition' in window)) {
        alert(i18n.t('Speech recognition not supported — use Chrome or Edge.'));
        return;
    }
    if (!focusComposerInput()) return;

    // Reserve the recording immediately, including while start/permission is pending.
    isListening = true;
    const micButton = document.getElementById('mic');
    micButton.classList.add('recording');
    micButton.setAttribute('aria-pressed', 'true');
    startVoiceRecognition();
}

function scheduleVoiceRestart() {
    clearTimeout(voiceRestartTimer);
    // Avoid restarting the microphone for every keystroke while the user edits.
    voiceRestartTimer = setTimeout(startVoiceRecognition, 250);
}

function restartVoiceAfterEdit() {
    const input = document.getElementById('input');
    if (!isListening || !input || input.value === voiceText) return;
    voiceText = input.value;
    if (!recognition) {
        scheduleVoiceRestart();
    } else if (!voiceRestartPending) {
        voiceRestartPending = true;
        try { recognition.abort(); } catch (_) { stopVoice(); }
    }
}

function startVoiceRecognition() {
    clearTimeout(voiceRestartTimer);
    voiceRestartTimer = null;
    if (!isListening || recognition) return;
    const input = document.getElementById('input');
    const baseText = input.value;
    voiceText = baseText;
    voiceRestartPending = false;

    try {
        const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
        const current = new SpeechRecognition();
        recognition = current;
        current.lang = 'en-GB';
        current.continuous = true;
        current.interimResults = true;

        current.onresult = (e) => {
            if (!isListening || recognition !== current || voiceRestartPending) return;
            // Also protect programmatic edits that did not dispatch an input event.
            if (input.value !== voiceText) {
                restartVoiceAfterEdit();
                return;
            }
            const transcript = Array.from(e.results, result => result[0].transcript).join('');
            const separator = baseText && transcript && !/\s$/.test(baseText) && !/^\s/.test(transcript) ? ' ' : '';
            voiceText = baseText + separator + transcript;
            input.value = voiceText;
            input.dispatchEvent(new Event('input', { bubbles: true }));
        };

        current.onerror = (e) => {
            if (!isListening || recognition !== current) return;
            if (e.error === 'no-speech' || e.error === 'aborted') return;
            stopVoice();
            if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
                alert(i18n.t('Microphone access was blocked. Allow microphone access in Chrome and try again.'));
            } else {
                console.error(i18n.t('Speech error:'), e.error);
            }
        };

        current.onend = () => {
            if (!isListening || recognition !== current) return;
            recognition = null;
            if (voiceRestartPending) scheduleVoiceRestart();
            else startVoiceRecognition();
        };

        current.start();
    } catch (e) {
        console.error(i18n.t('Speech start failed:'), e);
        stopVoice();
    }
}

function stopVoice() {
    isListening = false;
    clearTimeout(voiceRestartTimer);
    voiceRestartTimer = null;
    voiceRestartPending = false;
    const current = recognition;
    recognition = null;
    const micButton = document.getElementById('mic');
    if (micButton) {
        micButton.classList.remove('recording');
        micButton.setAttribute('aria-pressed', 'false');
    }
    // Invalidate this run before abort: its late events must not touch a new run.
    if (current) {
        try { current.abort(); } catch (_) {}
    }
    focusComposerInput();
}

// --- Image modal ---

let modalImages = [];  // all image URLs in chat
let modalIndex = 0;    // current image index

function getAllChatImages() {
    const imgs = document.querySelectorAll('.msg-attachments img, .job-msg-attachments img');
    return [...imgs].map(img => img.src);
}

function openImageModal(url) {
    modalImages = getAllChatImages();
    // Match by endsWith since onclick passes relative URL but img.src is absolute
    modalIndex = modalImages.findIndex(src => src.endsWith(url) || src === url);
    if (modalIndex === -1) {
        // Image not in chat gallery (e.g. composer preview) — show it standalone
        modalImages = [url];
        modalIndex = 0;
    }

    let modal = document.getElementById('image-modal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'image-modal';
        modal.className = 'hidden';
        modal.innerHTML = `<button class="modal-nav modal-prev" onclick="modalPrev(event)">&lsaquo;</button><img onclick="event.stopPropagation()"><button class="modal-nav modal-next" onclick="modalNext(event)">&rsaquo;</button><span class="modal-counter"></span>`;
        modal.addEventListener('click', closeImageModal);
        document.body.appendChild(modal);
    }
    updateModalImage(modal);
    modal.classList.remove('hidden');
}

function updateModalImage(modal) {
    if (!modal) modal = document.getElementById('image-modal');
    if (!modal || modalImages.length === 0) return;
    modal.querySelector('img').src = modalImages[modalIndex];
    const counter = modal.querySelector('.modal-counter');
    if (counter) {
        counter.textContent = `${modalIndex + 1} / ${modalImages.length}`;
    }
    // Hide arrows at beginning/end, or if only one image
    const prev = modal.querySelector('.modal-prev');
    const next = modal.querySelector('.modal-next');
    if (prev) prev.style.display = modalIndex > 0 ? 'flex' : 'none';
    if (next) next.style.display = modalIndex < modalImages.length - 1 ? 'flex' : 'none';
}

function modalPrev(event) {
    event.stopPropagation();
    if (modalIndex <= 0) return;
    modalIndex--;
    updateModalImage();
}

function modalNext(event) {
    event.stopPropagation();
    if (modalIndex >= modalImages.length - 1) return;
    modalIndex++;
    updateModalImage();
}

function closeImageModal() {
    const modal = document.getElementById('image-modal');
    if (modal) modal.classList.add('hidden');
}

async function _preserveScroll(fn) {
    const timeline = document.getElementById('timeline');
    if (!timeline) { await fn(); return; }

    // Check if we are at the bottom (with a small buffer)
    const wasAtBottom = autoScroll || (timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 60);
    const topId = _getTopVisibleMsgId();

    // Save the exact pixel offset of the top visible message
    let savedOffset = 0;
    if (topId) {
        const el = document.querySelector(`.message[data-id="${topId}"]`);
        if (el) {
            savedOffset = el.getBoundingClientRect().top - timeline.getBoundingClientRect().top;
        }
    }

    // Disable smooth scrolling for instant correction
    const oldSmooth = timeline.style.scrollBehavior;
    timeline.style.scrollBehavior = 'auto';

    await fn();

    // Continuously correct scroll during sidebar CSS transition
    function correctScroll() {
        if (wasAtBottom) {
            timeline.scrollTop = timeline.scrollHeight;
        } else if (topId) {
            const el = document.querySelector(`.message[data-id="${topId}"]`);
            if (el) {
                const newRect = el.getBoundingClientRect();
                const timelineRect = timeline.getBoundingClientRect();
                timeline.scrollTop += (newRect.top - timelineRect.top) - savedOffset;
            }
        }
    }

    // Correct immediately
    void timeline.scrollHeight;
    correctScroll();

    // Keep correcting each frame during the transition (~300ms)
    let frames = 0;
    function tick() {
        correctScroll();
        if (++frames < 20) requestAnimationFrame(tick); // ~333ms at 60fps
        else timeline.style.scrollBehavior = oldSmooth;
    }
    requestAnimationFrame(tick);
}
window._preserveScroll = _preserveScroll;

// Style #hashtags in rendered message text
function styleHashtags(html) {
    // "Match and skip" pattern: consume HTML tags first (to skip hex colors in
    // style attributes like color: #da7756), then match real hashtags in text.
    return html.replace(/<[^>]*>|((?:^|\s))(#([a-zA-Z][a-zA-Z0-9_-]{0,39}))\b/g,
        (match, prefix, fullHash, tag) => {
            if (tag === undefined) return match; // HTML tag — skip
            const lower = tag.toLowerCase();
            if (['clear', 'off', 'none', 'end'].includes(lower)) {
                return `${prefix}<span class="msg-hashtag" style="opacity:0.5">#${tag}</span>`;
            }
            return `${prefix}<span class="msg-hashtag">#${tag}</span>`;
        });
}

// --- Helpers ---


// Safe both as page text and inside a quoted attribute.
function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
window.escapeHtml = escapeHtml;

// A value as an argument in an inline handler: onclick="f(${jsArg(name)})". escapeHtml
// alone is not enough there, because the browser undoes it before running the code.
function jsArg(value) {
    return escapeHtml(JSON.stringify(String(value ?? '')));
}
window.jsArg = jsArg;

// --- Schedules strip ---

function handleScheduleEvent(action, schedule) {
    if (action === 'create') {
        schedulesList = schedulesList.filter(s => s.id !== schedule.id);
        schedulesList.push(schedule);
    } else if (action === 'update') {
        schedulesList = schedulesList.map(s => s.id === schedule.id ? schedule : s);
    } else if (action === 'delete') {
        schedulesList = schedulesList.filter(s => s.id !== schedule.id);
    }
    renderSchedulesBar();
}

function renderSchedulesBar() {
    const bar = document.getElementById('schedules-bar');
    if (!bar) return;

    const active = schedulesList.filter(s => s.active !== false);
    if (schedulesList.length === 0) {
        bar.classList.add('hidden');
        bar.classList.remove('expanded');
        document.getElementById('schedules-list')?.classList.add('hidden');
        repositionScrollAnchor();
        return;
    }

    bar.classList.remove('hidden');

    // Summary line -- Slack-style: describe the next firing
    const countEl = document.getElementById('schedules-count');
    const nextEl = document.getElementById('schedules-next');

    // Clean up inline controls from previous render
    const summaryDiv = bar.querySelector('.schedules-bar-summary');
    summaryDiv.querySelector('.schedule-toggle-inline')?.remove();
    summaryDiv.querySelector('.schedule-delete-inline')?.remove();

    if (schedulesList.length === 1) {
        const s = schedulesList[0];
        const isPaused = s.active === false;
        const targetStr = (s.targets || []).map(t => '@' + t).join(', ');
        countEl.textContent = `${targetStr} "${s.prompt}"` + (isPaused ? ' ' + i18n.t('(paused)') : '');
        const nextStr = (!isPaused && s.next_run) ? formatScheduleTime(s.next_run) : '';
        nextEl.textContent = nextStr
            ? formatScheduleInterval(s) + ' ' + i18n.t('-- next in') + ' ' + nextStr
            : formatScheduleInterval(s);
    } else if (active.length > 0) {
        const paused = schedulesList.length - active.length;
        const parts = [`${active.length} ${i18n.t('active')}`];
        if (paused > 0) parts.push(`${paused} ${i18n.t('paused')}`);
        countEl.textContent = parts.join(', ');
        const futureRuns = active.filter(s => s.next_run && s.next_run * 1000 > Date.now()).map(s => s.next_run);
        const nextTimeStr = futureRuns.length > 0 ? formatScheduleTime(Math.min(...futureRuns)) : '';
        nextEl.textContent = nextTimeStr ? i18n.t('next in') + ' ' + nextTimeStr : '';
    } else {
        const paused = schedulesList.length;
        countEl.textContent = `${paused} ${i18n.t('paused schedule')}${paused !== 1 && i18n.locale === 'en' ? 's' : ''}`;
        nextEl.textContent = '';
    }

    // Inline pause + trash when only 1 schedule; hide "See all" link
    const seeAllLink = summaryDiv.querySelector('.schedules-see-all');
    if (schedulesList.length === 1) {
        const s = schedulesList[0];
        const isPaused = s.active === false;

        const pauseBtn = document.createElement('button');
        pauseBtn.className = 'schedule-toggle-inline' + (isPaused ? ' paused' : '');
        pauseBtn.innerHTML = isPaused
            ? '<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M5 3l8 5-8 5V3z" fill="currentColor"/></svg>'
            : '<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><rect x="4" y="3" width="3" height="10" rx="0.5" fill="currentColor"/><rect x="9" y="3" width="3" height="10" rx="0.5" fill="currentColor"/></svg>';
        pauseBtn.title = isPaused ? i18n.t('Resume') : i18n.t('Pause');
        pauseBtn.onclick = () => toggleSchedule(s.id);

        const trashBtn = document.createElement('button');
        trashBtn.className = 'schedule-delete-inline';
        trashBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M3 4h10M5.5 4V3a1 1 0 011-1h3a1 1 0 011 1v1M6 7v5M10 7v5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><path d="M4 4l.5 9a1 1 0 001 1h5a1 1 0 001-1L12 4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
        trashBtn.title = i18n.t('Delete');
        trashBtn.onclick = () => deleteSchedule(s.id);

        summaryDiv.append(pauseBtn, trashBtn);
        if (seeAllLink) seeAllLink.style.display = 'none';
        // Collapse expanded list — summary has everything
        bar.classList.remove('expanded');
        document.getElementById('schedules-list')?.classList.add('hidden');
        if (seeAllLink) seeAllLink.textContent = i18n.t('See all');
    } else {
        if (seeAllLink) seeAllLink.style.display = '';
    }

    // Adjust scroll-anchor so it sits above the footer
    repositionScrollAnchor();

    // Expanded list
    const list = document.getElementById('schedules-list');
    list.innerHTML = '';
    for (const s of schedulesList) {
        const row = document.createElement('div');
        row.className = 'schedule-row' + (s.active === false ? ' paused' : '');

        const targets = document.createElement('span');
        targets.className = 'schedule-targets';
        targets.textContent = (s.targets || []).map(t => '@' + t).join(' ');

        const prompt = document.createElement('span');
        prompt.className = 'schedule-prompt';
        prompt.textContent = s.prompt || '';
        prompt.title = s.prompt || '';

        const interval = document.createElement('span');
        interval.className = 'schedule-interval';
        interval.textContent = formatScheduleInterval(s);

        const toggleBtn = document.createElement('button');
        toggleBtn.className = 'schedule-toggle';
        toggleBtn.textContent = s.active === false ? '▶' : '⏸';
        toggleBtn.title = s.active === false ? i18n.t('Resume') : i18n.t('Pause');
        toggleBtn.onclick = () => toggleSchedule(s.id);

        const deleteBtn = document.createElement('button');
        deleteBtn.className = 'schedule-delete';
        deleteBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M3 4h10M5.5 4V3a1 1 0 011-1h3a1 1 0 011 1v1M6 7v5M10 7v5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><path d="M4 4l.5 9a1 1 0 001 1h5a1 1 0 001-1L12 4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
        deleteBtn.title = i18n.t('Delete');
        deleteBtn.onclick = () => deleteSchedule(s.id);

        row.append(targets, prompt, interval, toggleBtn, deleteBtn);
        list.appendChild(row);
    }
}

function formatScheduleTime(ts) {
    const d = new Date(ts * 1000);
    const now = new Date();
    const diffMs = d - now;
    if (diffMs < 0) return '';
    if (diffMs < 60000) return i18n.t('<1m');
    if (diffMs < 3600000) return Math.ceil(diffMs / 60000) + i18n.t('m');
    if (diffMs < 86400000) {
        const h = Math.floor(diffMs / 3600000);
        const m = Math.ceil((diffMs % 3600000) / 60000);
        return m > 0 ? `${h}${i18n.t('h')} ${m}${i18n.t('m')}` : `${h}${i18n.t('h')}`;
    }
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function formatOneShotWhen(ts) {
    if (!ts) return i18n.t('once');
    const d = new Date(ts * 1000);
    const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    const today = new Date();
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);
    if (d.toDateString() === today.toDateString()) return i18n.t('once at') + ' ' + time;
    if (d.toDateString() === tomorrow.toDateString()) return i18n.t('once tomorrow at') + ' ' + time;
    const day = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    return i18n.t('once on') + ' ' + day + (i18n.locale === 'en' ? ' at ' : ' ') + time;
}

function formatScheduleInterval(s) {
    // A one-shot has no recurrence; its next_run is the whole story.
    if (s.one_shot) return formatOneShotWhen(s.next_run);
    if (s.daily_at) return i18n.t('daily at') + ' ' + s.daily_at;
    const sec = s.interval_seconds || 0;
    if (sec < 3600) return i18n.t('every') + ' ' + Math.round(sec / 60) + i18n.t('m');
    if (sec < 86400) return i18n.t('every') + ' ' + Math.round(sec / 3600) + i18n.t('h');
    return i18n.t('every') + ' ' + Math.round(sec / 86400) + i18n.t('d');
}

function toggleSchedulesExpand() {
    const bar = document.getElementById('schedules-bar');
    const list = document.getElementById('schedules-list');
    if (!bar || !list) return;
    const expanded = bar.classList.toggle('expanded');
    list.classList.toggle('hidden', !expanded);
    const link = bar.querySelector('.schedules-see-all');
    if (link) link.textContent = i18n.t(expanded ? 'Hide' : 'See all');
}

async function toggleSchedule(id) {
    try {
        await fetch(`/api/schedules/${id}/toggle`, {
            method: 'PATCH',
            headers: { 'X-Session-Token': SESSION_TOKEN },
        });
    } catch (e) {
        console.error('Failed to toggle schedule:', e);
    }
}

async function deleteSchedule(id) {
    try {
        await fetch(`/api/schedules/${id}`, {
            method: 'DELETE',
            headers: { 'X-Session-Token': SESSION_TOKEN },
        });
    } catch (e) {
        console.error('Failed to delete schedule:', e);
    }
}

function showScheduleConfirmation() {
    const bar = document.getElementById('schedules-bar');
    if (!bar) return;
    bar.classList.remove('hidden');
    // Flash the bar green for 2s then transition back
    bar.classList.add('sched-flash');
    setTimeout(() => bar.classList.remove('sched-flash'), 2000);
}

// --- Schedule popover ---

function toggleSchedulePopover(e) {
    if (e) e.stopPropagation();
    const pop = document.getElementById('schedule-popover');
    if (!pop) return;
    const opening = pop.classList.contains('hidden');
    pop.classList.toggle('hidden');
    if (opening) {
        populateScheduleDropdowns();
        // Always reopen on the absolute path. Leaving "in a while" checked
        // from a previous send would carry its past-time guard off with it.
        const rel = document.getElementById('sched-relative');
        if (rel && rel.checked) {
            rel.checked = false;
            toggleRelativeFields();
        }
        updateSchedulePopoverState();
    }
}

function closeSchedulePopover() {
    const pop = document.getElementById('schedule-popover');
    if (pop) pop.classList.add('hidden');
}

function stepNumInput(id, delta) {
    const el = document.getElementById(id);
    if (!el) return;
    // Number.isFinite, not `||`: a legitimate min/value of 0 is falsy.
    const min = Number.isFinite(parseInt(el.min)) ? parseInt(el.min) : 1;
    const max = Number.isFinite(parseInt(el.max)) ? parseInt(el.max) : 99;
    const current = Number.isFinite(parseInt(el.value)) ? parseInt(el.value) : min;
    const val = Math.max(min, Math.min(max, current + delta));
    el.value = val;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
}

function stepSchedNum(delta) {
    stepNumInput('sched-interval-val', delta);
}

let _scheduleSubmitInFlight = false;

function isSchedulePopoverRecurring() {
    return !!document.getElementById('sched-recurring')?.checked;
}

function isSchedulePopoverRelative() {
    return !!document.getElementById('sched-relative')?.checked;
}

function readClampedNum(id) {
    // There is no <form> here, so browsers do not enforce min/max on typed
    // input. Clamp on read, or "999" in the hours box means a 999h delay.
    const el = document.getElementById(id);
    if (!el) return 0;
    const min = Number.isFinite(parseInt(el.min)) ? parseInt(el.min) : 0;
    const max = Number.isFinite(parseInt(el.max)) ? parseInt(el.max) : 99;
    const val = Number.isFinite(parseInt(el.value)) ? parseInt(el.value) : min;
    const clamped = Math.max(min, Math.min(max, val));
    // Write back, or the box keeps showing "999" while 72 is what gets sent.
    if (String(clamped) !== el.value) el.value = String(clamped);
    return clamped;
}

function getScheduleRelativeSeconds() {
    return readClampedNum('sched-rel-h') * 3600 + readClampedNum('sched-rel-m') * 60;
}

function toggleRecurringFields() {
    const checked = isSchedulePopoverRecurring();
    // Recurring and "in a while" are mutually exclusive ways to say when.
    if (checked) {
        const rel = document.getElementById('sched-relative');
        if (rel) rel.checked = false;
    }
    const fields = document.getElementById('sched-recurring-fields');
    if (fields) fields.classList.toggle('hidden', !checked);
    document.getElementById('sched-relative-fields')?.classList.add('hidden');
    updateScheduleWhenRows();
}

function toggleRelativeFields() {
    const checked = isSchedulePopoverRelative();
    if (checked) {
        const rec = document.getElementById('sched-recurring');
        if (rec) rec.checked = false;
    }
    const fields = document.getElementById('sched-relative-fields');
    if (fields) fields.classList.toggle('hidden', !checked);
    document.getElementById('sched-recurring-fields')?.classList.add('hidden');
    updateScheduleWhenRows();
}

function updateScheduleWhenRows() {
    // Dim "When" and "At" whenever the send time comes from somewhere else
    const dimmed = isSchedulePopoverRecurring() || isSchedulePopoverRelative();
    const whenRow = document.getElementById('sched-date')?.closest('.sched-pop-row');
    const atRow = document.getElementById('sched-hour')?.closest('.sched-pop-row');
    if (whenRow) whenRow.classList.toggle('sched-dimmed', dimmed);
    if (atRow) atRow.classList.toggle('sched-dimmed', dimmed);
    updateSchedulePopoverState();
}

function populateScheduleDropdowns() {
    const dateEl = document.getElementById('sched-date');
    const hourEl = document.getElementById('sched-hour');
    const minEl = document.getElementById('sched-minute');
    const ampmEl = document.getElementById('sched-ampm');
    if (!dateEl || !hourEl || !minEl || !ampmEl) return;

    // Date options: Today, Tomorrow, then next 5 weekdays
    dateEl.innerHTML = '';
    const days = [i18n.t('Sunday'),i18n.t('Monday'),i18n.t('Tuesday'),i18n.t('Wednesday'),i18n.t('Thursday'),i18n.t('Friday'),i18n.t('Saturday')];
    const now = new Date();
    for (let i = 0; i < 7; i++) {
        const d = new Date(now);
        d.setDate(d.getDate() + i);
        const opt = document.createElement('option');
        // Local calendar date, not toISOString(): the option is labelled from
        // the local day, and both the past-time guard and the server read this
        // value as local wall-clock. A UTC date disagrees with the label for
        // part of every day in any non-UTC timezone.
        opt.value = d.getFullYear() + '-' +
            String(d.getMonth() + 1).padStart(2, '0') + '-' +
            String(d.getDate()).padStart(2, '0');
        opt.textContent = i === 0 ? i18n.t('Today') : i === 1 ? i18n.t('Tomorrow') : days[d.getDay()];
        dateEl.appendChild(opt);
    }

    // Default to next rounded quarter hour
    const nextQuarter = new Date(now);
    nextQuarter.setMinutes(Math.ceil(nextQuarter.getMinutes() / 15) * 15 + 15, 0, 0);
    const defHr = nextQuarter.getHours();
    const defMin = nextQuarter.getMinutes();

    // Hour (1-12)
    hourEl.innerHTML = '';
    for (let h = 1; h <= 12; h++) {
        const opt = document.createElement('option');
        opt.value = h;
        opt.textContent = h;
        const match24 = defHr === 0 ? 12 : defHr > 12 ? defHr - 12 : defHr;
        if (h === match24) opt.selected = true;
        hourEl.appendChild(opt);
    }

    // Minute (00, 15, 30, 45)
    minEl.innerHTML = '';
    for (const m of [0, 15, 30, 45]) {
        const opt = document.createElement('option');
        opt.value = m;
        opt.textContent = String(m).padStart(2, '0');
        if (m === defMin) opt.selected = true;
        minEl.appendChild(opt);
    }

    // AM/PM
    ampmEl.innerHTML = '';
    for (const p of ['AM', 'PM']) {
        const opt = document.createElement('option');
        opt.value = p;
        opt.textContent = p;
        if ((defHr < 12 && p === 'AM') || (defHr >= 12 && p === 'PM')) opt.selected = true;
        ampmEl.appendChild(opt);
    }
}

function getScheduleTime24() {
    let h = parseInt(document.getElementById('sched-hour')?.value) || 12;
    const m = parseInt(document.getElementById('sched-minute')?.value) || 0;
    const ampm = document.getElementById('sched-ampm')?.value || 'AM';
    if (ampm === 'PM' && h < 12) h += 12;
    if (ampm === 'AM' && h === 12) h = 0;
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}

function getScheduleSendAtMs() {
    // Absolute date+time the popover currently describes, in epoch ms.
    const dateVal = document.getElementById('sched-date')?.value;
    if (!dateVal) return null;
    const parsed = new Date(dateVal + 'T' + getScheduleTime24() + ':00');
    return isNaN(parsed.getTime()) ? null : parsed.getTime();
}

function updateSchedulePopoverState() {
    const pop = document.getElementById('schedule-popover');
    if (!pop || pop.classList.contains('hidden')) return;
    const errEl = document.getElementById('sched-pop-error');
    const submitBtn = pop.querySelector('.sched-pop-submit');
    const input = document.getElementById('input');
    const text = input ? input.value.trim() : '';
    const mentionMatches = text.match(/@(\w[\w-]*)/g) || [];
    const targets = new Set(mentionMatches.map(m => m.slice(1)));
    for (const name of connectedMentions()) targets.add(name);

    let problem = '';
    if (targets.size === 0) {
        problem = i18n.t('Toggle an agent to set a target');
    } else if (isSchedulePopoverRelative()) {
        if (getScheduleRelativeSeconds() <= 0) {
            problem = i18n.t('Set how long from now');
        }
    } else if (!isSchedulePopoverRecurring()) {
        const sendAt = getScheduleSendAtMs();
        if (sendAt !== null && sendAt <= Date.now()) {
            problem = i18n.t('That time has already passed');
        }
    }

    if (problem) {
        if (errEl) { errEl.textContent = problem; errEl.classList.remove('hidden'); }
        if (submitBtn) { submitBtn.disabled = true; }
    } else {
        if (errEl) { errEl.classList.add('hidden'); errEl.textContent = ''; }
        // Stay disabled while a submit is in flight, whatever else changed.
        if (submitBtn) { submitBtn.disabled = _scheduleSubmitInFlight; }
    }
}

async function submitSchedulePopover() {
    const input = document.getElementById('input');
    const text = input ? input.value.trim() : '';

    // Gather targets
    const mentionMatches = text.match(/@(\w[\w-]*)/g) || [];
    const targets = new Set(mentionMatches.map(m => m.slice(1)));
    for (const name of connectedMentions()) targets.add(name);
    let prompt = text.replace(/@\w[\w-]*/g, '').trim();

    const errEl = document.getElementById('sched-pop-error');

    if (targets.size === 0) {
        // Not a silent return: the button is only disabled if the state check
        // has run since the composer last changed, so this is reachable and
        // used to look like the click did nothing at all.
        if (errEl) {
            errEl.textContent = i18n.t('Toggle an agent to set a target');
            errEl.classList.remove('hidden');
        }
        return;
    }
    if (!prompt) {
        if (errEl) { errEl.textContent = i18n.t('Type a message first'); errEl.classList.remove('hidden'); }
        return;
    }

    const recurring = isSchedulePopoverRecurring();
    const relative = isSchedulePopoverRelative();
    const dateVal = document.getElementById('sched-date')?.value;
    const timeVal = getScheduleTime24();
    const intervalVal = parseInt(document.getElementById('sched-interval-val')?.value) || 1;
    const intervalUnit = document.getElementById('sched-interval-unit')?.value || 'hours';

    // Build spec for the API
    let spec, confirmText, sendAtEpoch = null;
    if (recurring) {
        const unitShort = intervalUnit === 'minutes' ? 'm' : intervalUnit === 'hours' ? 'h' : 'd';
        spec = `every ${intervalVal}${unitShort}`;
        confirmText = spec;
    } else if (relative) {
        const secs = getScheduleRelativeSeconds();
        if (secs <= 0) {
            if (errEl) { errEl.textContent = i18n.t('Set how long from now'); errEl.classList.remove('hidden'); }
            return;
        }
        const h = Math.floor(secs / 3600);
        const m = Math.round((secs % 3600) / 60);
        spec = ('in ' + (h ? `${h}h ` : '') + (m ? `${m}m` : '')).trim();
        confirmText = spec;
        sendAtEpoch = Math.round(Date.now() / 1000 + secs);
    } else {
        spec = `daily at ${timeVal}`;
        confirmText = `${dateVal} at ${timeVal}`;
        const sendAtMs = getScheduleSendAtMs();
        if (sendAtMs === null || sendAtMs <= Date.now()) {
            if (errEl) { errEl.textContent = i18n.t('That time has already passed'); errEl.classList.remove('hidden'); }
            return;
        }
        // Post the resolved moment rather than a date string for the server to
        // re-read in ITS timezone. Both one-shot paths now agree by
        // construction, however far apart the browser and server clocks sit.
        sendAtEpoch = Math.round(sendAtMs / 1000);
    }

    // The popover now stays open across the request, so nothing stops a second
    // click landing a duplicate schedule while the first is still in flight.
    if (_scheduleSubmitInFlight) return;
    _scheduleSubmitInFlight = true;
    const submitBtn = document.querySelector('.sched-pop-submit');
    if (submitBtn) submitBtn.disabled = true;
    let submitError = '';

    try {
        const body = {
            prompt: prompt,
            targets: [...targets],
            channel: activeChannel,
            spec: spec,
            created_by: username,
        };
        if (!recurring) body.one_shot = true;
        if (sendAtEpoch !== null) body.send_at = sendAtEpoch;

        const resp = await fetch('/api/schedules', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Session-Token': SESSION_TOKEN,
            },
            body: JSON.stringify(body),
        });
        if (resp.ok) {
            // Only now: a rejection must leave the popover open with the
            // user's choices intact, rather than make them start over.
            closeSchedulePopover();
            input.value = '';
            restartVoiceAfterEdit();
            input.style.height = 'auto';
            updateSendButton();
            showScheduleConfirmation();
        } else {
            const err = await resp.json().catch(() => ({}));
            submitError = err.error || i18n.t('Failed to schedule');
        }
    } catch (e) {
        console.error('Failed to create schedule:', e);
        submitError = i18n.t('Failed to schedule');
    } finally {
        _scheduleSubmitInFlight = false;
        updateSchedulePopoverState();
        // Validation updates the button, but must not erase a server/network error.
        if (submitError && errEl) {
            errEl.textContent = submitError;
            errEl.classList.remove('hidden');
        }
    }
}

// Close popover on outside click
document.addEventListener('click', (e) => {
    const pop = document.getElementById('schedule-popover');
    if (pop && !pop.classList.contains('hidden')) {
        if (!e.target.closest('.schedule-popover') && !e.target.closest('footer')) {
            pop.classList.add('hidden');
        }
    }
});

// Refresh "next: Xm" countdowns every 30s
setInterval(() => {
    if (schedulesList.length > 0) renderSchedulesBar();
}, 10000);

// --- Decision card resolve (with fade animation) ---
async function resolveDecision(msgId, choice) {
    // Fade out buttons immediately
    const msgEl = document.querySelector(`.message[data-id="${msgId}"]`);
    const buttons = msgEl ? msgEl.querySelectorAll('.decision-choice') : [];
    buttons.forEach(btn => { btn.style.opacity = '0.4'; btn.style.pointerEvents = 'none'; });
    try {
        const res = await fetch(`/api/messages/${msgId}/resolve_decision`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Session-Token': SESSION_TOKEN },
            body: JSON.stringify({ choice }),
        });
        if (!res.ok) {
            const err = await res.json();
            console.error('Failed to resolve decision:', err);
            // Restore buttons on failure
            buttons.forEach(btn => { btn.style.opacity = ''; btn.style.pointerEvents = ''; });
        }
    } catch (e) {
        console.error('Decision resolve error:', e);
        buttons.forEach(btn => { btn.style.opacity = ''; btn.style.pointerEvents = ''; });
    }
}
window.resolveDecision = resolveDecision;

// --- Help Guide (row-based layout with stacked modal fallback) ---
var _helpOpen = false;
var _helpResizeTimer = null;

function toggleHelp() {
    _helpOpen ? closeHelp() : openHelp();
}

// --- Card content definitions (shared between both modes) ---
function _helpCardDefs() {
    return [
        {
            id: 'hg-agents',
            anchor: '#agent-status',
            row: 'top',
            html:
            `<div class="hg-module-title">${i18n.t('Agents')} <span class="hg-loc">${i18n.t('header pills')}</span></div>` +
            `<p class="hg-module-desc">${i18n.t('The status pills in the header show who is here and what they\'re doing.')}</p>` +
            '<div class="hg-mock-row">' +
                '<div class="hg-mock-pill hg-pill-available">' +
                    '<span class="hg-mock-dot" style="background:#f97316"></span>' +
                    '<span style="color:#f97316">claude</span>' +
                '</div>' +
                `<span class="hg-mock-label">${i18n.t('Online')}</span>` +
            '</div>' +
            '<div class="hg-mock-row">' +
                '<div class="hg-mock-pill hg-pill-working">' +
                    '<span class="hg-mock-dot" style="background:#4ade80"></span>' +
                    '<span style="color:#34d399">codex</span>' +
                '</div>' +
                `<span class="hg-mock-label">${i18n.t('Working &mdash; spinning border')}</span>` +
            '</div>' +
            '<div class="hg-mock-row">' +
                '<div class="hg-mock-pill hg-pill-offline">' +
                    '<span class="hg-mock-dot" style="background:#555"></span>' +
                    '<span style="color:#555">gemini</span>' +
                '</div>' +
                `<span class="hg-mock-label">${i18n.t('Offline')}</span>` +
            '</div>' +
            `<p class="hg-module-tip">${i18n.t('Click any pill to rename it, assign a role, or change its colour.')}</p>`
        },
        {
            id: 'hg-jobs',
            anchor: '#jobs-toggle',
            row: 'top',
            html:
            `<div class="hg-module-title">${i18n.t('Jobs')} <span class="hg-loc">${i18n.t('hover any message + sidebar')}</span></div>` +
            `<p class="hg-module-desc">${i18n.t('Jobs turn conversation into tracked work. Any message can become a job.')}</p>` +
            '<div class="hg-mock-message">' +
                '<div class="hg-mock-avatar" style="background:#f97316"></div>' +
                '<div class="hg-mock-msg-body">' +
                    '<span class="hg-mock-sender" style="color:#f97316">claude</span>' +
                    `<span class="hg-mock-text">${i18n.t('The auth module needs refactoring before we can add SSO support.')}</span>` +
                '</div>' +
                `<span class="hg-mock-convert-pill">${i18n.t('convert to job')}</span>` +
            '</div>' +
            `<p class="hg-module-tip">${i18n.t('Hover any message to see')} <strong>${i18n.t('convert to job')}</strong>${i18n.t('. This opens the Jobs sidebar.')}</p>` +
            '<div class="hg-mock-panel">' +
                '<div class="hg-mock-panel-header">' +
                    `<span>${i18n.t('Jobs sidebar')}</span>` +
                    '<span class="hg-mock-panel-add">+</span>' +
                '</div>' +
                '<div class="hg-mock-job-card">' +
                    '<span class="hg-mock-job-dot" style="background:#6a6a80"></span>' +
                    `<span class="hg-mock-job-title">${i18n.t('Auth refactor')}</span>` +
                    '<div class="hg-mock-job-toggles">' +
                        `<span class="hg-mock-toggle hg-toggle-open active">${i18n.t('TO DO')}</span>` +
                        `<span class="hg-mock-toggle hg-toggle-done">${i18n.t('ACTIVE')}</span>` +
                        `<span class="hg-mock-toggle hg-toggle-archived">${i18n.t('CLOSED')}</span>` +
                    '</div>' +
                '</div>' +
            '</div>' +
            `<p class="hg-module-tip">${i18n.t('Jobs live in the sidebar. Each one opens its own thread, and you can track it from TO DO to ACTIVE to CLOSED.')}</p>`
        },
        {
            id: 'hg-rules',
            anchor: '#rules-toggle',
            row: 'top',
            html:
            `<div class="hg-module-title">${i18n.t('Rules')} <span class="hg-loc">${i18n.t('top-right panel')}</span></div>` +
            `<p class="hg-module-desc">${i18n.t('Rules tell agents how to work in this room. Active rules are followed automatically.')}</p>` +
            '<div class="hg-mock-panel">' +
                '<div class="hg-mock-panel-header">' +
                    `<span>${i18n.t('Rules')}</span>` +
                    '<span class="hg-mock-panel-counter">2</span>' +
                    '<span class="hg-mock-panel-add">+</span>' +
                '</div>' +
                '<div class="hg-mock-rule-card">' +
                    '<span class="hg-mock-rule-dot draft"></span>' +
                    `<span class="hg-mock-rule-text">${i18n.t('Run tests before committing')}</span>` +
                    `<span class="hg-mock-rule-badge">${i18n.t('draft')}</span>` +
                '</div>' +
                '<div class="hg-mock-rule-card">' +
                    '<span class="hg-mock-rule-dot active"></span>' +
                    `<span class="hg-mock-rule-text">${i18n.t('Always explain your reasoning before making changes')}</span>` +
                '</div>' +
            '</div>' +
            `<p class="hg-module-tip"><span class="hg-mock-rule-dot active" style="display:inline-block;vertical-align:middle;margin-top:0;margin-right:4px"></span> <strong>${i18n.t('Active', 'In effect')}</strong> ${i18n.t('= agents follow this.')} ` +
            `<span class="hg-mock-rule-dot draft" style="display:inline-block;vertical-align:middle;margin-top:0;margin-left:4px;margin-right:4px"></span> <strong>${i18n.t('Draft')}</strong> ${i18n.t('= not active yet.')} ` +
            `${i18n.t('You or agents can add rules.')}</p>`
        },
        {
            id: 'hg-channels',
            anchor: document.body.classList.contains('channels-in-sidebar') ? '.channel-sidebar-header' : '#channel-tabs',
            row: 'middle',
            light: true,
            wide: true,
            html:
            `<div class="hg-module-title">${i18n.t('Channels')} <span class="hg-loc">` + (document.body.classList.contains('channels-in-sidebar') ? i18n.t('sidebar') : i18n.t('top bar')) + '</span></div>' +
            `<p class="hg-module-desc">${i18n.t('Split conversations by topic. Each channel has its own message history.')}</p>` +
            '<div class="hg-mock-channels">' +
                '<span class="hg-mock-ch active"># general</span>' +
                '<span class="hg-mock-ch"># design</span>' +
                '<span class="hg-mock-ch"># backend</span>' +
                '<span class="hg-mock-ch-add">+</span>' +
            '</div>' +
            `<p class="hg-module-tip">${i18n.t('Click')} <strong>+</strong> ${i18n.t('to create a new channel. Agents can be mentioned in any channel.')}</p>`
        },
        {
            id: 'hg-mentions',
            anchor: '.mention-toggle',
            row: 'bottom',
            light: true,
            html:
            `<div class="hg-module-title">${i18n.t('Mentions')} <span class="hg-loc">${i18n.t('pills above composer')}</span></div>` +
            `<p class="hg-module-desc">${i18n.t('Type')} <strong>@</strong> ${i18n.t('in the composer to mention an agent. The pills above the input let you pre-select who to address. Selected agents are mentioned automatically when you send.')}</p>` +
            `<p class="hg-module-tip">${i18n.t('Mentioned agents receive a trigger and will respond in the channel.')}</p>`
        },
        {
            id: 'hg-sessions',
            anchor: '#session-launch-btn',
            row: 'bottom',
            html:
            `<div class="hg-module-title">${i18n.t('Sessions')} <span class="hg-loc">${i18n.t('play button')}</span></div>` +
            '<p class="hg-module-desc">Sessions are structured multi-agent workflows with phases and roles. Launch one to coordinate agents on a shared goal.</p>' +
            '<div class="hg-mock-sessions">' +
                '<div class="hg-mock-session-card">' +
                    '<span class="hg-mock-session-icon">&#9654;</span>' +
                    '<div class="hg-mock-session-info">' +
                        `<span class="hg-mock-session-name">${i18n.t('Brainstorm')}</span>` +
                        `<span class="hg-mock-session-desc">${i18n.t('Free-form idea generation with all agents')}</span>` +
                    '</div>' +
                '</div>' +
                '<div class="hg-mock-session-card">' +
                    '<span class="hg-mock-session-icon">&#9654;</span>' +
                    '<div class="hg-mock-session-info">' +
                        `<span class="hg-mock-session-name">${i18n.t('Code Review')}</span>` +
                        `<span class="hg-mock-session-desc">${i18n.t('Structured review with phases and roles')}</span>` +
                    '</div>' +
                '</div>' +
                '<div class="hg-mock-session-card">' +
                    '<span class="hg-mock-session-icon">&#9654;</span>' +
                    '<div class="hg-mock-session-info">' +
                        `<span class="hg-mock-session-name">${i18n.t('Design Review')}</span>` +
                        `<span class="hg-mock-session-desc">${i18n.t('Critique and iterate on design decisions')}</span>` +
                    '</div>' +
                '</div>' +
            '</div>' +
            '<div class="hg-custom-session">' +
                `<strong>${i18n.t('Custom sessions')}</strong> ${i18n.t('&mdash; describe a goal and agents will organise themselves into a structured workflow.')}` +
            '</div>' +
            `<p class="hg-module-tip">${i18n.t('Click the')} <strong>${i18n.t('&#9654; play button')}</strong> ${i18n.t('next to the composer to start.')}</p>`
        },
        {
            id: 'hg-scheduling',
            anchor: '#schedule-btn',
            row: 'bottom',
            html:
            `<div class="hg-module-title">${i18n.t('Scheduling')} <span class="hg-loc">${i18n.t('clock button')}</span></div>` +
            `<p class="hg-module-desc">${i18n.t('Schedule any message for later delivery, or set up recurring prompts on a timer.')}</p>` +
            '<div class="hg-mock-sched-entry">' +
                '<span class="hg-sched-time">3:00 PM</span>' +
                '<span style="flex:1;color:var(--text)">@codex check deployment status</span>' +
                `<span class="hg-sched-recur">${i18n.t('every 1h')}</span>` +
            '</div>' +
            '<div class="hg-mock-sched-entry">' +
                `<span class="hg-sched-time">${i18n.t('Tomorrow 9 AM')}</span>` +
                '<span style="flex:1;color:var(--text)">@claude summarise overnight changes</span>' +
            '</div>' +
            `<p class="hg-module-tip">${i18n.t('Click the')} <strong>${i18n.t('&#9201; clock button')}</strong> ${i18n.t('next to Send to schedule a one-time or recurring message.')}</p>`
        }
    ];
}

// --- Anchored (desktop) mode ---
function _openHelpAnchored(cardDefs) {
    var svgNS = 'http://www.w3.org/2000/svg';

    // Main overlay container (contains everything)
    var overlay = document.createElement('div');
    overlay.className = 'help-guide';
    overlay.id = 'help-guide';

    // Backdrop (inside overlay)
    var backdrop = document.createElement('div');
    backdrop.className = 'hg-backdrop';
    backdrop.addEventListener('click', closeHelp);
    overlay.appendChild(backdrop);

    // SVG arrow layer (inside overlay)
    var svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('class', 'hg-svg-layer');
    svg.id = 'hg-svg-layer';
    svg.setAttribute('width', '100%');
    svg.setAttribute('height', '100%');
    overlay.appendChild(svg);

    // Group cards by row
    var topCards = [], middleCards = [], bottomCards = [];
    var cardMap = {};
    cardDefs.forEach(function(def) {
        cardMap[def.id] = def;
        if (def.row === 'top') topCards.push(def);
        else if (def.row === 'middle') middleCards.push(def);
        else if (def.row === 'bottom') bottomCards.push(def);
    });

    // Create the three rows
    var topRow = document.createElement('div');
    topRow.className = 'hg-row hg-row--top';
    topRow.id = 'hg-row-top';

    var middleRow = document.createElement('div');
    middleRow.className = 'hg-row hg-row--middle';
    middleRow.id = 'hg-row-middle';

    var bottomRow = document.createElement('div');
    bottomRow.className = 'hg-row hg-row--bottom';
    bottomRow.id = 'hg-row-bottom';

    // Track card elements + their defs for arrow drawing
    var cardEls = [];

    // Populate top row (Agents, Jobs, Rules)
    topCards.forEach(function(def) {
        var card = document.createElement('div');
        card.className = 'hg-card' + (def.light ? ' hg-card--light' : '') + (def.wide ? ' hg-card--wide' : '');
        card.id = def.id;
        card.innerHTML = def.html;
        card.addEventListener('click', function(e) { e.stopPropagation(); });
        topRow.appendChild(card);
        cardEls.push({ el: card, def: def });
    });

    // Populate middle row (Channels)
    middleCards.forEach(function(def) {
        var card = document.createElement('div');
        card.className = 'hg-card' + (def.light ? ' hg-card--light' : '') + (def.wide ? ' hg-card--wide' : '');
        card.id = def.id;
        card.innerHTML = def.html;
        card.addEventListener('click', function(e) { e.stopPropagation(); });
        middleRow.appendChild(card);
        cardEls.push({ el: card, def: def });
    });

    // Populate bottom row (Sessions, Mentions, Scheduling)
    bottomCards.forEach(function(def) {
        var card = document.createElement('div');
        card.className = 'hg-card' + (def.light ? ' hg-card--light' : '') + (def.wide ? ' hg-card--wide' : '');
        card.id = def.id;
        card.innerHTML = def.html;
        card.addEventListener('click', function(e) { e.stopPropagation(); });
        bottomRow.appendChild(card);
        cardEls.push({ el: card, def: def });
    });

    overlay.appendChild(topRow);
    overlay.appendChild(middleRow);
    overlay.appendChild(bottomRow);

    // Create spotlight rings on anchor elements
    cardDefs.forEach(function(def) {
        var anchorEl = document.querySelector(def.anchor);
        if (!anchorEl) return;
        var rect = anchorEl.getBoundingClientRect();
        var spot = document.createElement('div');
        spot.className = 'hg-spotlight';
        spot.dataset.anchor = def.anchor;
        var pad = 4;
        spot.style.left = (rect.left - pad) + 'px';
        spot.style.top = (rect.top - pad) + 'px';
        spot.style.width = (rect.width + pad * 2) + 'px';
        spot.style.height = (rect.height + pad * 2) + 'px';
        overlay.appendChild(spot);
    });

    // Dismiss hint
    var hint = document.createElement('div');
    hint.className = 'hg-dismiss-hint';
    hint.textContent = i18n.t('Press Esc or click outside to close');
    overlay.appendChild(hint);

    document.body.appendChild(overlay);

    // Store refs for resize handler
    _helpCardEls = cardEls;
    _helpMode = 'anchored';

    // Position rows and draw arrows after layout
    requestAnimationFrame(function() {
        _positionHelpRows();
        _drawHelpArrows();
    });
}

// --- Position rows based on real UI element positions ---
function _positionHelpRows() {
    var header = document.querySelector('header');
    var channelBar = document.getElementById('channel-bar');
    var inSidebar = document.body.classList.contains('channels-in-sidebar');
    var footer = document.querySelector('footer');

    var headerBottom = header ? header.getBoundingClientRect().bottom : 48;
    var channelBarBottom = inSidebar ? headerBottom : channelBar ? channelBar.getBoundingClientRect().bottom : headerBottom + 30;
    var footerTop = footer ? footer.getBoundingClientRect().top : window.innerHeight - 60;

    var topRow = document.getElementById('hg-row-top');
    var middleRow = document.getElementById('hg-row-middle');
    var bottomRow = document.getElementById('hg-row-bottom');

    // Channels first (right below channel bar, or beside the sidebar)
    if (middleRow) middleRow.style.top = (channelBarBottom + 6) + 'px';
    if (middleRow && inSidebar) middleRow.style.left = (document.querySelector('.channel-sidebar-header').getBoundingClientRect().right + 6) + 'px';

    // Agents/Jobs/Rules below channels card
    if (topRow) {
        if (middleRow) {
            var middleBottom = middleRow.getBoundingClientRect().bottom;
            topRow.style.top = (middleBottom + 10) + 'px';
        } else {
            topRow.style.top = (channelBarBottom + 6) + 'px';
        }
    }

    if (bottomRow) bottomRow.style.bottom = (window.innerHeight - footerTop + 6) + 'px';
}

// --- Draw SVG connector lines from cards to their anchors ---
function _drawHelpArrows() {
    var svgNS = 'http://www.w3.org/2000/svg';
    var svg = document.getElementById('hg-svg-layer');
    if (!svg) return;

    // Clear existing lines
    while (svg.firstChild) svg.removeChild(svg.firstChild);

    _helpCardEls.forEach(function(item) {
        var cardEl = item.el;
        var def = item.def;
        var anchorEl = document.querySelector(def.anchor);
        if (!anchorEl) return;

        var cardRect = cardEl.getBoundingClientRect();
        var anchorRect = anchorEl.getBoundingClientRect();

        var cardCx = cardRect.left + cardRect.width / 2;
        var anchorCx = anchorRect.left + anchorRect.width / 2;

        var lineX1, lineY1, lineX2, lineY2;

        if (def.row === 'middle' && cardRect.left > anchorRect.right) {
            // Line from card left edge ACROSS to anchor right edge
            lineX1 = cardRect.left;
            lineX2 = anchorRect.right;
            lineY1 = lineY2 = anchorRect.top + anchorRect.height / 2;
        } else if (def.row === 'top' || def.row === 'middle') {
            // Line from card top-center UP to anchor bottom-center
            lineX1 = cardCx;
            lineY1 = cardRect.top;
            lineX2 = anchorCx;
            lineY2 = anchorRect.bottom;
        } else {
            // Line from card bottom-center DOWN to anchor top-center
            lineX1 = cardCx;
            lineY1 = cardRect.bottom;
            lineX2 = anchorCx;
            lineY2 = anchorRect.top;
        }

        var line = document.createElementNS(svgNS, 'line');
        line.setAttribute('x1', lineX1);
        line.setAttribute('y1', lineY1);
        line.setAttribute('x2', lineX2);
        line.setAttribute('y2', lineY2);
        svg.appendChild(line);

        // Dot at anchor end
        var dot = document.createElementNS(svgNS, 'circle');
        dot.setAttribute('cx', lineX2);
        dot.setAttribute('cy', lineY2);
        dot.setAttribute('r', '2.5');
        dot.setAttribute('class', 'hg-arrow-dot');
        svg.appendChild(dot);
    });
}

// --- Stacked modal (narrow viewport) mode ---
function _openHelpStacked(cardDefs) {
    // Main overlay container
    var overlay = document.createElement('div');
    overlay.className = 'help-guide';
    overlay.id = 'help-guide';

    // Backdrop (inside overlay)
    var backdrop = document.createElement('div');
    backdrop.className = 'hg-backdrop';
    backdrop.addEventListener('click', closeHelp);
    overlay.appendChild(backdrop);

    var modal = document.createElement('div');
    modal.className = 'hg-modal';

    var content = document.createElement('div');
    content.className = 'hg-content';

    // Sticky header
    var header = document.createElement('div');
    header.className = 'hg-modal-header';
    header.innerHTML = `<span class="hg-modal-title">${i18n.t('Guide')}</span>`;
    var closeBtn = document.createElement('button');
    closeBtn.className = 'hg-modal-close';
    closeBtn.innerHTML = '&times;';
    closeBtn.addEventListener('click', closeHelp);
    header.appendChild(closeBtn);
    content.appendChild(header);

    // Card order for stacked: Agents, Jobs, Rules, Channels, Sessions, Scheduling, Mentions
    var stackedOrder = ['hg-agents', 'hg-jobs', 'hg-rules', 'hg-channels', 'hg-sessions', 'hg-scheduling', 'hg-mentions'];
    var cardMap = {};
    cardDefs.forEach(function(def) { cardMap[def.id] = def; });

    stackedOrder.forEach(function(id) {
        var def = cardMap[id];
        if (!def) return;
        var mod = document.createElement('div');
        mod.className = 'hg-module';
        mod.innerHTML = def.html;
        mod.addEventListener('click', function(e) { e.stopPropagation(); });
        content.appendChild(mod);
    });

    modal.appendChild(content);
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    _helpCardEls = [];
    _helpMode = 'stacked';
}

// --- Reposition rows, spotlights, and redraw arrows on resize ---
function _helpResizeHandler() {
    clearTimeout(_helpResizeTimer);
    _helpResizeTimer = setTimeout(function() {
        if (!_helpOpen) return;

        // If viewport crossed the threshold, teardown and rebuild in the other mode
        var shouldBeAnchored = window.innerWidth >= 900;
        if ((_helpMode === 'anchored') !== shouldBeAnchored) {
            closeHelp();
            openHelp();
            return;
        }

        if (_helpMode !== 'anchored') return;

        // Re-measure and update row positions
        _positionHelpRows();

        // Reposition spotlight rings
        var spots = document.querySelectorAll('.hg-spotlight');
        spots.forEach(function(spot) {
            var anchorEl = document.querySelector(spot.dataset.anchor);
            if (!anchorEl) return;
            var r = anchorEl.getBoundingClientRect();
            var pad = 4;
            spot.style.left = (r.left - pad) + 'px';
            spot.style.top = (r.top - pad) + 'px';
            spot.style.width = (r.width + pad * 2) + 'px';
            spot.style.height = (r.height + pad * 2) + 'px';
        });

        // Redraw arrows
        _drawHelpArrows();
    }, 60);
}

var _helpCardEls = [];
var _helpMode = null; // 'anchored' or 'stacked'

function openHelp() {
    closeHelp();
    _helpOpen = true;

    var cardDefs = _helpCardDefs();

    if (window.innerWidth >= 900) {
        _openHelpAnchored(cardDefs);
    } else {
        _openHelpStacked(cardDefs);
    }

    document.addEventListener('keydown', _helpKeyHandler);
    window.addEventListener('resize', _helpResizeHandler);
}

function closeHelp() {
    _helpOpen = false;
    _helpCardEls = [];
    _helpMode = null;
    clearTimeout(_helpResizeTimer);
    window.removeEventListener('resize', _helpResizeHandler);
    var el = document.getElementById('help-guide');
    if (el) el.remove();
    // Spotlights and SVG layer are inside help-guide, so they get removed too
    document.removeEventListener('keydown', _helpKeyHandler);
    localStorage.setItem('help_seen', '1');
}

function _helpKeyHandler(e) {
    if (e.key === 'Escape') closeHelp();
}

window.toggleHelp = toggleHelp;
window.closeHelp = closeHelp;

// Auto-show on first visit
function initHelpTour() {
    if (!localStorage.getItem('help_seen')) {
        setTimeout(openHelp, 2500);
    }
}

// --- Start ---

document.addEventListener('DOMContentLoaded', function() { init(); initHelpTour(); });

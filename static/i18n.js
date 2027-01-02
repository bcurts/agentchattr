// Run once on the static shell, before chat history or other user content is mounted.
// Dynamic views call t() at the point where they create a UI label.
const i18n = (() => {
    const key = 'agentchattr-language';
    let preferred;
    try {
        preferred = localStorage.getItem(key);
    } catch { /* Use the browser locale if storage is unavailable. */ }

    const useChinese = preferred === 'zh-CN' ||
        (!preferred && /^zh(?:$|-(?:CN|SG|Hans)(?:-|$))/i.test(navigator.language));
    const locale = useChinese ? 'zh-CN' : 'en';

    function t(source, key = source) {
        return useChinese && Object.hasOwn(zhCN, key) ? zhCN[key] : source;
    }

    document.documentElement.lang = locale;
    if (useChinese) {
        const nodes = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        while (nodes.nextNode()) {
            const node = nodes.currentNode;
            if (node.parentElement.closest('script, style, [lang]:not(html)')) continue;
            const label = node.data.trim();
            if (label && t(label) !== label) node.data = node.data.replace(label, t(label));
        }
        for (const el of document.querySelectorAll('[title], [aria-label], [placeholder]')) {
            for (const attr of ['title', 'aria-label', 'placeholder']) {
                if (el.hasAttribute(attr)) el.setAttribute(attr, t(el.getAttribute(attr)));
            }
        }
    }

    const select = document.getElementById('setting-language');
    select.value = locale;
    select.addEventListener('change', () => {
        if (select.value === locale) return;
        if (!confirm(t('Reload to change the language? Unsaved drafts and attachments will be lost.'))) {
            select.value = locale;
            return;
        }
        try {
            localStorage.setItem(key, select.value);
        } catch {
            select.value = locale;
            alert(t('Could not save the language. Allow site storage and try again.'));
            return;
        }
        location.reload();
    });

    return { locale, t };
})();

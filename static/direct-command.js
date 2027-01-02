/* "//compact" is typed into one agent's own terminal as "/compact". The composer says what
   will happen before it is sent. The server applies the same rules (router.direct_command). */
(function () {
    'use strict';
    // Tags, then "//" and a command, on one line. "// a comment" and pasted code do not match.
    const SHAPE = /^((?:@[\w-]+\s+)*)\/\/(?:([a-z][\w:-]*)([^\n]*))?$/i;

    function agentsFor(tag) {
        if (agentConfig[tag]) return [tag];
        const names = Object.keys(agentConfig).filter(n => agentConfig[n].state !== 'pending');
        return tag === 'all' ? names : names.filter(n => agentConfig[n].base === tag);
    }

    // null when the text is an ordinary message. Tags in the text win over the lit buttons.
    function directCommand(text) {
        const m = SHAPE.exec(text.trim());
        if (!m) return null;
        if (!m[2]) return { shown: '//', note: i18n.t('Type a command for an agent\'s own terminal, like //compact') };
        const typed = (m[1].match(/[\w-]+/g) || []).map(n => n.toLowerCase());
        const agents = [...new Set((typed.length ? typed : [...activeMentions]).flatMap(agentsFor))];
        const command = `/${m[2]}${m[3]}`.trim();
        if (agents.length === 1) {
            const label = agentConfig[agents[0]].label || agents[0];
            return { shown: command, note: `${i18n.t('Enter types this into')} ${label}${i18n.t('\'s terminal')}`, message: `@${agents[0]} /${command}` };
        }
        return { shown: command, note: agents.length
            ? `${i18n.t('Works with one agent at a time, and')} ${agents.length} ${i18n.t('are tagged. Tag one by its full name')}`
            : i18n.t('Tag one agent, and this is typed into its terminal') };
    }

    window.directCommand = directCommand;
})();

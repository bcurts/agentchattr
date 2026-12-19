/* Drag an agent in the header, or its tag button above the message box, to put the agents in
   your own order. Both bars share the order, and this browser remembers it. */
(function () {
    'use strict';
    const KEY = 'agentchattr-agent-order';
    const EDGE = 40;  // px from the end of a bar where a drag starts scrolling it
    let drag = null;  // { bar, el, name, startX, x, moved, target, after }
    let redraw = null;

    function saved() {
        try {
            const names = JSON.parse(localStorage.getItem(KEY));
            return Array.isArray(names) ? names : [];
        } catch { return []; }
    }

    const save = names => localStorage.setItem(KEY, JSON.stringify(names.slice(-200)));

    // Agents you have not placed yet go last. Agents that are closed keep their place.
    function fullOrder(names) {
        const order = saved();
        return [...order, ...names.filter(n => !order.includes(n))];
    }

    function sortAgents(config) {
        return Object.fromEntries(fullOrder(Object.keys(config)).filter(n => n in config).map(n => [n, config[n]]));
    }

    function renameInAgentOrder(oldName, newName) {
        const order = saved();
        if (order.includes(oldName)) save(order.filter(n => n !== newName).map(n => n === oldName ? newName : n));
    }

    function clearMarks() {
        drag.bar.querySelectorAll('.drop-left, .drop-right').forEach(el => el.classList.remove('drop-left', 'drop-right'));
    }

    function mark() {
        clearMarks();
        const others = [...drag.bar.children].filter(el => el !== drag.el);
        const next = others.find(el => { const r = el.getBoundingClientRect(); return drag.x < r.left + r.width / 2; });
        const over = next || others[others.length - 1];
        if (!over) return;
        drag.target = over.dataset.agent;
        drag.after = !next;
        over.classList.add(next ? 'drop-left' : 'drop-right');
    }

    function scrollAtEdge() {
        if (!drag?.moved) return;
        const r = drag.bar.getBoundingClientRect();
        const step = drag.x < r.left + EDGE ? -6 : drag.x > r.right - EDGE ? 6 : 0;
        if (step) { drag.bar.scrollLeft += step; mark(); }
        requestAnimationFrame(scrollAtEdge);
    }

    function move(e) {
        drag.x = e.clientX;
        if (!drag.moved) {
            if (Math.abs(e.clientX - drag.startX) < 5) return;
            drag.moved = true;
            drag.el.classList.add('dragging');
            document.body.classList.add('agent-dragging');
            requestAnimationFrame(scrollAtEdge);
        }
        mark();
    }

    function end(e) {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', end);
        window.removeEventListener('pointercancel', end);
        window.removeEventListener('keydown', cancel, true);
        clearMarks();
        const d = drag;
        drag = null;
        d.el.classList.remove('dragging');
        document.body.classList.remove('agent-dragging');
        if (d.moved) {
            // The click that ends a drag must not tag the agent or open its menu
            const stop = ev => { ev.stopPropagation(); ev.preventDefault(); };
            window.addEventListener('click', stop, { capture: true, once: true });
            setTimeout(() => window.removeEventListener('click', stop, true), 0);
        }
        if (d.moved && d.target && e.type === 'pointerup') {
            const order = fullOrder(Object.keys(window.agentConfig)).filter(n => n !== d.name);
            order.splice(order.indexOf(d.target) + (d.after ? 1 : 0), 0, d.name);
            save(order);
        }
        const draw = redraw;
        redraw = null;
        if (draw) draw();
        if (d.moved) window.reorderAgents();
    }

    function cancel(e) {
        if (e.key !== 'Escape') return;
        e.stopPropagation();
        end(e);
    }

    function setupAgentBar(id) {
        const bar = document.getElementById(id);
        bar.addEventListener('pointerdown', e => {
            const el = e.target.closest('[data-agent]');
            if (!el || e.button !== 0 || e.pointerType === 'touch' || drag) return;  // touch scrolls the bar
            drag = { bar, el, name: el.dataset.agent, startX: e.clientX, x: e.clientX, moved: false, target: null, after: false };
            window.addEventListener('pointermove', move);
            window.addEventListener('pointerup', end);
            window.addEventListener('pointercancel', end);
            window.addEventListener('keydown', cancel, true);
        });
        // A plain mouse wheel scrolls a bar that is too long to fit
        bar.addEventListener('wheel', e => {
            if (e.deltaX || bar.scrollWidth <= bar.clientWidth) return;
            e.preventDefault();
            bar.scrollLeft += e.deltaY;
        }, { passive: false });
    }

    window.sortAgents = sortAgents;
    window.renameInAgentOrder = renameInAgentOrder;
    window.setupAgentBar = setupAgentBar;
    // Never rebuild the bars under a drag; draw them once it ends.
    window.afterAgentDrag = draw => { if (drag) redraw = draw; else draw(); };
})();

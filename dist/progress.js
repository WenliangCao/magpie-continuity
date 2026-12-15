function ordinary(item) {
    return item?.type === 'message' && item.role === 'assistant' &&
        (item.phase == null || item.phase === 'commentary') &&
        item.delivery == null && item.questions == null && item.moderation == null &&
        item.memoryCitation == null && item.memory_citation == null;
}
function simple(part) {
    return part?.type === 'output_text' && typeof part.text === 'string' &&
        !part.annotations?.length && !part.logprobs?.length;
}
function empty(item) {
    const part = Array.isArray(item?.content) && item.content.length === 1 ? item.content[0] : undefined;
    return ordinary(item) && item.status === 'completed' && simple(part) && part.text.trim() === '';
}
export function cleanOutput(response) {
    if (Array.isArray(response?.output) && response.output.some(empty)) {
        return { ...response, output: response.output.filter(item => !empty(item)) };
    }
}
// Codex creates a row on output_item.added. Delay that event until the first
// visible character. A whitespace prefix is normally just one token.
function open(pending, event) {
    const content = [{ type: 'output_text', annotations: [], ...pending.part, text: pending.text }];
    return { ...pending.start, sequence_number: event.sequence_number, output_index: event.output_index,
        item: { ...pending.start.item, content } };
}
export function progress(event, state) {
    if (event.type === 'response.created') {
        state.pending = undefined;
        state.hidden = undefined;
        state.lastHidden = undefined;
        return;
    }
    const index = event.output_index;
    const removed = state.hidden;
    if (index == null) {
        if (removed && Array.isArray(event.response?.output)) {
            event.response.output = event.response.output.filter(x => !x.id || !removed.has(x.id));
            return event;
        }
        return;
    }
    if (!Number.isInteger(index) || index < 0)
        return;
    let changed;
    if (removed) {
        // Usually all hidden rows precede this item. Handle late events as well.
        let shift = removed.size;
        if (index <= (state.lastHidden ?? -1)) {
            shift = 0;
            for (const at of removed.values())
                if (at < index)
                    shift++;
        }
        if (shift) {
            event.output_index = index - shift;
            changed = event;
        }
    }
    if (event.type === 'response.output_item.added') {
        const item = event.item;
        if (!ordinary(item) || !item.id || (item.content?.length && !empty({ ...item, status: 'completed' })))
            return changed;
        if (!state.pending)
            state.pending = new Map();
        const part = Array.isArray(item.content) ? item.content[0] : undefined;
        state.pending.set(index, { start: event, part, text: part?.text || '' });
        return null;
    }
    const pending = state.pending?.get(index);
    if (!pending || (event.item_id && event.item_id !== pending.start.item?.id))
        return changed;
    switch (event.type) {
        case 'response.content_part.added':
            if (simple(event.part)) {
                pending.part = event.part;
                pending.text = event.part.text || pending.text;
                if (!pending.text.trim())
                    return null;
                state.pending?.delete(index);
                return open(pending, event);
            }
            return changed;
        case 'response.output_text.delta':
            if (typeof event.delta !== 'string')
                return changed;
            pending.text += event.delta;
            if (pending.text.length < 8192 && !event.delta.trim())
                return null;
            state.pending?.delete(index);
            return open(pending, event);
        case 'response.content_part.done':
        case 'response.output_text.done':
            if ((event.text || event.part?.text || '').trim())
                pending.visible = true;
            return null;
        case 'response.output_item.done':
            state.pending?.delete(index);
            if (!pending.visible && event.item?.id && event.item.id === pending.start.item?.id && empty(event.item)) {
                if (!state.hidden)
                    state.hidden = new Map();
                state.hidden.set(event.item.id, index);
                state.lastHidden = Math.max(state.lastHidden || 0, index);
                return null;
            }
            // Providers without deltas send a complete item. Codex can read it directly.
            return event;
        default:
            return changed;
    }
}

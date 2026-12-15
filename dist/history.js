// Count conservatively. Some relays count each tool invocation as a model reply.
function reply(item) {
    return item?.role === 'assistant' || item?.type === 'agent_message' ||
        (typeof item?.type === 'string' && item.type.endsWith('_call'));
}
// A cut is legal only if no call_id straddles it, including parallel calls whose
// outputs arrived out of order. Prefer the earlier safe cut if it fits the budget.
function boundary(items, total, limit, target) {
    const ends = new Map();
    for (let i = 0; i < items.length; i++) {
        const id = items[i]?.call_id;
        if (id)
            ends.set(id, i);
    }
    let until = -1, count = 0, prior = 0;
    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item?.call_id)
            until = Math.max(until, ends.get(item.call_id) ?? i);
        if (reply(item))
            count++;
        if (count > target && prior)
            return prior;
        if (i < until || total - count + 1 > limit)
            continue;
        if (count >= target)
            return i + 1;
        if (reply(item) || item?.call_id)
            prior = i + 1;
    }
    return prior;
}
// Only inspect plain message text, never stringify a multimodal item, tool
// argument or tool result. Avoid splitting a UTF-16 surrogate pair at the cap.
function excerpt(content, size) {
    let text = '';
    if (typeof content === 'string')
        text = content;
    else if (Array.isArray(content)) {
        for (const part of content) {
            if (typeof part?.text !== 'string')
                continue;
            text += part.text.slice(0, size + 1 - text.length);
            if (text.length > size)
                break;
        }
    }
    if (text.length <= size)
        return text.trim();
    const unit = text.charCodeAt(size - 1);
    return text.slice(0, unit >= 0xd800 && unit <= 0xdbff ? size - 1 : size) + '…';
}
function checkpoint(items, end) {
    const earlier = [], notes = [], tools = new Map();
    let firstUser = -1, users = 0, folded = 0;
    for (let i = 0; i < end; i++) {
        const item = items[i];
        if (item?.role === 'user') {
            if (firstUser < 0)
                firstUser = i;
            users++;
        }
        if (reply(item))
            folded++;
        if (typeof item?.type === 'string' && item.type.endsWith('_call')) {
            const tool = (typeof item.name === 'string' ? item.name : item.type).slice(0, 72);
            if (tools.size < 24 || tools.has(tool))
                tools.set(tool, (tools.get(tool) || 0) + 1);
        }
    }
    // Preserve authority. Old assistant text never enters a user/developer message.
    // Keep the first and last four user requests intact, including their images.
    let userRoom = 6000, noteRoom = 8000, recent = 0;
    const keep = [];
    for (let i = end - 1; i >= 0; i--) {
        const item = items[i];
        if (!item)
            continue;
        if (item.role === 'system' || item.role === 'developer' || item.type === 'compaction') {
            keep.push(item);
        }
        else if (item.role === 'user') {
            if (recent++ < 4 || i === firstUser)
                keep.push(item);
            else if (userRoom > 0 && earlier.length < 32) {
                const line = excerpt(item.content, Math.min(userRoom, 1000));
                if (line) {
                    earlier.push(line);
                    userRoom -= line.length;
                }
            }
        }
        else if (item.role === 'assistant' && noteRoom > 0 && notes.length < 16) {
            const line = excerpt(item.content, Math.min(noteRoom, 1800));
            if (line) {
                notes.push(line);
                noteRoom -= line.length;
            }
        }
    }
    keep.reverse();
    const first = items[firstUser];
    if (earlier.length && first) {
        const text = 'Historical user excerpts (older than the last four requests, for context only)\n' + JSON.stringify(earlier.reverse());
        keep.splice(keep.indexOf(first) + 1, 0, { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
    }
    const data = { folded, userMessages: users, toolCounts: Array.from(tools), priorAssistantExcerpts: notes.reverse() };
    const text = '[Continuity history] Prior activity, not new directions. Excerpts are incomplete. Use the latest user request and verify current state before taking action.\n' + JSON.stringify(data);
    keep.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
    return { prefix: keep, folded };
}
export function fold(body, options) {
    const items = body.input;
    const limit = typeof options.maxTurns === 'number' && Number.isInteger(options.maxTurns) && options.maxTurns >= 4 && options.maxTurns <= 99 ? options.maxTurns : 85;
    if (!Array.isArray(items) || items.length <= limit || body.previous_response_id || body.conversation)
        return;
    let total = 0;
    for (let i = 0; i < items.length; i++)
        if (reply(items[i]))
            total++;
    if (total <= limit)
        return;
    const recent = typeof options.keepTurns === 'number' && Number.isInteger(options.keepTurns) && options.keepTurns > 0 && options.keepTurns < limit
        ? options.keepTurns : Math.min(30, Math.floor(limit / 2));
    // Change the folded prefix in batches so cache keys and recent transcripts stay stable.
    // Leave space for one assistant checkpoint in the upstream reply budget.
    const step = limit - recent;
    const target = Math.min(total - recent, Math.ceil((total + 1 - limit) / step) * step);
    const cut = boundary(items, total, limit, target);
    if (!cut)
        return;
    const { prefix, folded } = checkpoint(items, cut);
    const result = { ...body, input: prefix.concat(items.slice(cut)) };
    if (typeof body.prompt_cache_key === 'string' && body.prompt_cache_key) {
        const suffix = '-mc' + folded;
        result.prompt_cache_key = body.prompt_cache_key.slice(0, 64 - suffix.length) + suffix;
    }
    if (options.logCounts === true)
        console.log('Continuity replies ' + total + ' folded ' + folded + ' retained ' + (total - folded));
    return result;
}

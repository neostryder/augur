type ObjectValue = Record<string, unknown>;
export const object = (value: unknown): ObjectValue => value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const number = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? value : 0;

function blocks(content: unknown): ObjectValue[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  return list(content).map(part => {
    const p = object(part);
    if (p.type === 'text') return { type: 'text', text: p.text };
    if (p.type === 'image_url') {
      const image = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/i.exec(String(object(p.image_url).url ?? ''));
      if (image) return { type: 'image', source: { type: 'base64', media_type: image[1], data: image[2] } };
    }
    throw new Error('This route accepts text and images supplied as data URLs.');
  });
}

export function anthropicRequest(body: ObjectValue): ObjectValue {
  const system: ObjectValue[] = [], messages: Array<{ role: string; content: ObjectValue[] }> = [];
  for (const value of list(body.messages)) {
    const m = object(value), content = blocks(m.content);
    if (m.role === 'system' || m.role === 'developer') { system.push(...content); continue; }
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    if (m.role === 'tool') {
      const result = { type: 'tool_result', tool_use_id: m.tool_call_id, content: [...content] };
      content.splice(0, content.length, result);
    } else for (const value of list(m.tool_calls)) {
      const call = object(value), fn = object(call.function);
      let input: unknown;
      try { input = JSON.parse(String(fn.arguments ?? '{}')); } catch { throw new Error('Tool arguments must be valid JSON.'); }
      content.push({ type: 'tool_use', id: call.id, name: fn.name, input });
    }
    const previous = messages.at(-1);
    if (previous?.role === role) previous.content.push(...content);
    else messages.push({ role, content });
  }
  const tools = list(body.tools).map(value => {
    const fn = object(object(value).function);
    return { name: fn.name, description: fn.description, input_schema: fn.parameters ?? { type: 'object' } };
  });
  const choice = object(object(body.tool_choice).function).name;
  const toolChoice = body.tool_choice === 'required' ? { type: 'any' } : typeof choice === 'string' ? { type: 'tool', name: choice } : { type: 'auto' };
  return {
    model: body.model, messages, max_tokens: body.max_completion_tokens ?? body.max_tokens ?? 4096, stream: body.stream === true,
    ...(system.length ? { system } : {}), ...(tools.length && body.tool_choice !== 'none' ? { tools, tool_choice: { ...toolChoice, ...(body.parallel_tool_calls === false ? { disable_parallel_tool_use: true } : {}) } } : {}),
    ...(body.temperature !== undefined ? { temperature: body.temperature } : {}), ...(body.top_p !== undefined ? { top_p: body.top_p } : {}),
    ...(typeof body.stop === 'string' ? { stop_sequences: [body.stop] } : Array.isArray(body.stop) ? { stop_sequences: body.stop } : {}),
  };
}

const finish = (value: unknown): string => value === 'tool_use' ? 'tool_calls' : value === 'max_tokens' ? 'length' : value === 'refusal' ? 'content_filter' : 'stop';
const tool = (block: ObjectValue, args: string) => ({ id: block.id, type: 'function', function: { name: block.name, arguments: args } });

function usage(value: ObjectValue): ObjectValue {
  const cached = number(value.cache_read_input_tokens), written = number(value.cache_creation_input_tokens);
  const input = number(value.input_tokens) + cached + written, output = number(value.output_tokens);
  return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output, prompt_tokens_details: { cached_tokens: cached, cache_write_tokens: written } };
}

export function anthropicReply(body: ObjectValue): ObjectValue {
  const content = list(body.content).map(object);
  const text = content.filter(c => c.type === 'text').map(c => c.text).join('');
  const reasoning = content.filter(c => c.type === 'thinking').map(c => c.thinking).join('');
  const calls = content.filter(c => c.type === 'tool_use').map(c => tool(c, JSON.stringify(c.input ?? {})));
  return { id: body.id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: body.model, usage: usage(object(body.usage)), choices: [
    { index: 0, message: { role: 'assistant', content: text || null, ...(reasoning ? { reasoning_content: reasoning } : {}), ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: finish(body.stop_reason) },
  ] };
}

export function anthropicStream(): (event: ObjectValue) => ObjectValue[] {
  let id: unknown, model: unknown, counts: ObjectValue = {};
  const created = Math.floor(Date.now() / 1000), tools = new Map<unknown, number>();
  const base = () => ({ id, model, created, object: 'chat.completion.chunk' });
  const chunk = (delta: ObjectValue, reason: string | null = null) => ({ ...base(), choices: [{ index: 0, delta, finish_reason: reason }] });
  return event => {
    const delta = object(event.delta), block = object(event.content_block);
    switch (event.type) {
      case 'message_start': {
        const message = object(event.message);
        id = message.id; model = message.model; counts = object(message.usage);
        return [chunk({ role: 'assistant', content: '' })];
      }
      case 'content_block_start': {
        if (block.type === 'tool_use') {
          const index = tools.size;
          tools.set(event.index, index);
          return [chunk({ tool_calls: [{ index, ...tool(block, Object.keys(object(block.input)).length ? JSON.stringify(block.input) : '') }] })];
        }
        if (block.type === 'text' && block.text) return [chunk({ content: block.text })];
        if (block.type === 'thinking' && block.thinking) return [chunk({ reasoning_content: block.thinking })];
        return [];
      }
      case 'content_block_delta': {
        if (delta.type === 'text_delta') return [chunk({ content: delta.text })];
        if (delta.type === 'thinking_delta') return [chunk({ reasoning_content: delta.thinking })];
        if (delta.type === 'input_json_delta') return [chunk({ tool_calls: [{ index: tools.get(event.index), function: { arguments: delta.partial_json } }] })];
        return [];
      }
      case 'message_delta':
        counts = { ...counts, ...object(event.usage) };
        return delta.stop_reason ? [chunk({}, finish(delta.stop_reason))] : [];
      case 'message_stop': return [{ ...base(), choices: [], usage: usage(counts) }];
      default: return [];
    }
  };
}

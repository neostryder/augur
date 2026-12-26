import { randomUUID } from 'node:crypto';
import { object } from './gateway-anthropic.ts';

type RecordValue = Record<string, unknown>;
type Tool = { type: 'function' | 'custom'; name: string; namespace?: string };
type Emit = (type: string, fields: RecordValue) => Promise<void>;

function items(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('An array is required.');
  return value;
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new Error('A string is required.');
  return value;
}

function content(value: unknown): RecordValue[] {
  if (typeof value === 'string') return value ? [{ type: 'text', text: value }] : [];
  return items(value).map(entry => {
    const part = object(entry);
    if (part.type === 'input_text' || part.type === 'output_text') return { type: 'text', text: text(part.text) };
    if (part.type === 'input_image') {
      const image = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/i.exec(text(part.image_url));
      if (image) return { type: 'image', source: { type: 'base64', media_type: image[1], data: image[2] } };
    }
    throw new Error('Use text or an inline image.');
  });
}

export function claudeResponses(body: RecordValue): { request: RecordValue; mapping: Map<string, Tool> } {
  if (body.previous_response_id || body.conversation || body.background || body.store) {
    throw new Error('The request must supply its conversation and use a foreground stream.');
  }
  const format = object(object(body.text).format);
  if (format.type && format.type !== 'text') throw new Error('Claude standby accepts text responses.');
  const mapping = new Map<string, Tool>(), names = new Map<string, string>();
  const tools: RecordValue[] = [];
  const key = (name: string, namespace?: string) => JSON.stringify([namespace, name]);
  function add(value: unknown, namespace?: string): void {
    const tool = object(value), name = text(tool.name);
    if (tool.type === 'namespace' && namespace === undefined) {
      for (const child of items(tool.tools)) add(child, name);
      return;
    }
    if (tool.type !== 'function' && tool.type !== 'custom') throw new Error('This route accepts Codex function and custom tools.');
    const wireName = namespace === undefined ? name : `${namespace}__${name}`;
    if (!/^[a-z0-9_-]{1,64}$/i.test(wireName) || mapping.has(wireName)) throw new Error('The request has an invalid or ambiguous tool name.');
    mapping.set(wireName, { type: tool.type, name, ...(namespace !== undefined ? { namespace } : {}) });
    names.set(key(name, namespace), wireName);
    const schema = tool.type === 'custom'
      ? { type: 'object', properties: { input: { type: 'string' } }, required: ['input'], additionalProperties: false }
      : tool.parameters ?? { type: 'object', properties: {} };
    tools.push({ name: wireName, description: tool.description ?? '', input_schema: schema });
  }
  for (const tool of items(body.tools ?? [])) add(tool);

  const system = content(body.instructions ?? '');
  const messages: { role: 'user' | 'assistant'; content: RecordValue[] }[] = [];
  function append(role: 'user' | 'assistant', blocks: RecordValue[]): void {
    if (!blocks.length) return;
    const previous = messages.at(-1);
    if (previous?.role === role) previous.content.push(...blocks);
    else messages.push({ role, content: blocks });
  }
  const input = typeof body.input === 'string' ? [{ type: 'message', role: 'user', content: body.input }] : items(body.input);
  for (const value of input) {
    const item = object(value);
    switch (item.type ?? 'message') {
      case 'message':
        if (item.role === 'system' || item.role === 'developer') system.push(...content(item.content));
        else if (item.role === 'user' || item.role === 'assistant') append(item.role, content(item.content));
        else throw new Error('The request has an unsupported message role.');
        break;
      case 'function_call':
      case 'custom_tool_call': {
        const name = text(item.name);
        const wireName = names.get(key(name, typeof item.namespace === 'string' ? item.namespace : undefined)) ?? name;
        append('assistant', [{ type: 'tool_use', id: text(item.call_id), name: wireName,
          input: item.type === 'function_call' ? JSON.parse(text(item.arguments) || '{}') : { input: text(item.input) } }]);
        break;
      }
      case 'function_call_output':
      case 'custom_tool_call_output':
        append('user', [{ type: 'tool_result', tool_use_id: text(item.call_id),
          content: typeof item.output === 'string' ? item.output : content(item.output) }]);
        break;
      case 'reasoning':
        break;
      default:
        throw new Error('The request has an unsupported conversation item.');
    }
  }

  const request: RecordValue = { model: body.model, messages, max_tokens: body.max_output_tokens, stream: true };
  if (system.length) request.system = system;
  if (tools.length && body.tool_choice !== 'none') {
    const selected = object(body.tool_choice);
    let choice: RecordValue;
    if (selected.type === 'function' || selected.type === 'custom') {
      const name = names.get(key(text(selected.name), typeof selected.namespace === 'string' ? selected.namespace : undefined));
      if (!name) throw new Error('The selected tool is unavailable.');
      choice = { type: 'tool', name };
    } else if (body.tool_choice === 'required') choice = { type: 'any' };
    else if (body.tool_choice === 'auto' || body.tool_choice === undefined) choice = { type: 'auto' };
    else throw new Error('The request has an unsupported tool choice.');
    request.tools = tools;
    request.tool_choice = { ...choice, ...(body.parallel_tool_calls === false ? { disable_parallel_tool_use: true } : {}) };
  }
  return { request, mapping };
}

type Block = { item: RecordValue; outputIndex: number; fragments: string[]; initial?: RecordValue };
const tokenCount = (x: unknown): number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : 0;

export class ClaudeResponsesStream {
  private readonly output: RecordValue[] = [];
  private readonly active = new Map<unknown, Block>();
  private readonly response: RecordValue;
  private readonly mapping: Map<string, Tool>;
  private readonly emit: Emit;
  private usage: RecordValue = {};
  private stopReason: unknown;

  constructor(model: string, mapping: Map<string, Tool>, emit: Emit) {
    this.mapping = mapping;
    this.emit = emit;
    this.response = { id: 'resp_' + randomUUID(), object: 'response', created_at: Math.floor(Date.now() / 1000),
      model, status: 'in_progress', output: this.output, error: null, incomplete_details: null, usage: null };
  }

  private async start(index: unknown, source: RecordValue): Promise<void> {
    const id = randomUUID(), outputIndex = this.output.length;
    let item: RecordValue;
    if (source.type === 'text') item = { type: 'message', id: 'msg_' + id, role: 'assistant', status: 'in_progress', content: [] };
    else if (source.type === 'tool_use') {
      const tool = this.mapping.get(text(source.name));
      if (!tool) throw new Error('The provider returned an undeclared tool.');
      item = { id: 'fc_' + id, type: tool.type === 'function' ? 'function_call' : 'custom_tool_call',
        call_id: text(source.id), name: tool.name, status: 'in_progress', ...(tool.namespace !== undefined ? { namespace: tool.namespace } : {}),
        ...(tool.type === 'function' ? { arguments: '' } : { input: '' }) };
    } else return;
    this.output.push(item);
    this.active.set(index, { item, outputIndex, fragments: [], initial: object(source.input) });
    await this.emit('response.output_item.added', { output_index: outputIndex, item });
    if (item.type === 'message') {
      const part = { type: 'output_text', text: '', annotations: [] };
      item.content = [part];
      await this.emit('response.content_part.added', { output_index: outputIndex, content_index: 0, item_id: item.id, part });
      if (typeof source.text === 'string' && source.text) await this.delta(index, { type: 'text_delta', text: source.text });
    }
  }

  private async delta(index: unknown, delta: RecordValue): Promise<void> {
    const block = this.active.get(index);
    if (!block) return;
    const fields = { output_index: block.outputIndex, item_id: block.item.id };
    if (block.item.type === 'message' && delta.type === 'text_delta') {
      const value = text(delta.text);
      block.fragments.push(value);
      await this.emit('response.output_text.delta', { ...fields, content_index: 0, delta: value });
    } else if (delta.type === 'input_json_delta') {
      const value = text(delta.partial_json);
      block.fragments.push(value);
      if (block.item.type === 'function_call') await this.emit('response.function_call_arguments.delta', { ...fields, delta: value });
    }
  }

  private async end(index: unknown): Promise<void> {
    const block = this.active.get(index);
    if (!block) return;
    this.active.delete(index);
    const { item, outputIndex, fragments } = block, fields = { output_index: outputIndex, item_id: item.id };
    const value = fragments.join('');
    item.status = 'completed';
    if (item.type === 'message') {
      const part = { type: 'output_text', text: value, annotations: [] };
      item.content = [part];
      await this.emit('response.output_text.done', { ...fields, content_index: 0, text: value });
      await this.emit('response.content_part.done', { ...fields, content_index: 0, part });
    } else if (item.type === 'function_call') {
      item.arguments = value || JSON.stringify(block.initial ?? {});
      await this.emit('response.function_call_arguments.done', { ...fields, arguments: item.arguments, name: item.name });
    } else {
      item.input = text(object(value ? JSON.parse(value) : block.initial).input);
      await this.emit('response.custom_tool_call_input.done', { ...fields, input: item.input });
    }
    await this.emit('response.output_item.done', { output_index: outputIndex, item });
  }

  async push(event: RecordValue): Promise<void> {
    if (event.type === 'message_start') {
      this.usage = object(object(event.message).usage);
      await this.emit('response.created', { response: this.response });
      await this.emit('response.in_progress', { response: this.response });
    } else if (event.type === 'content_block_start') await this.start(event.index, object(event.content_block));
    else if (event.type === 'content_block_delta') await this.delta(event.index, object(event.delta));
    else if (event.type === 'content_block_stop') await this.end(event.index);
    else if (event.type === 'message_delta') {
      this.usage = { ...this.usage, ...object(event.usage) };
      this.stopReason = object(event.delta).stop_reason;
    } else if (event.type === 'message_stop') {
      if (this.active.size) throw new Error('The provider stream ended with unfinished output.');
      const cached = tokenCount(this.usage.cache_read_input_tokens), written = tokenCount(this.usage.cache_creation_input_tokens);
      const input = tokenCount(this.usage.input_tokens) + cached + written, output = tokenCount(this.usage.output_tokens);
      this.response.usage = { input_tokens: input, output_tokens: output, total_tokens: input + output,
        input_tokens_details: { cached_tokens: cached, cache_write_tokens: written }, output_tokens_details: { reasoning_tokens: 0 } };
      const incomplete = this.stopReason === 'max_tokens' || this.stopReason === 'refusal';
      this.response.status = incomplete ? 'incomplete' : 'completed';
      this.response.incomplete_details = incomplete ? { reason: this.stopReason === 'refusal' ? 'content_filter' : 'max_output_tokens' } : null;
      await this.emit(incomplete ? 'response.incomplete' : 'response.completed', { response: this.response });
    }
  }
}

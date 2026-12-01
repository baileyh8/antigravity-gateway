'use strict';

// Anthropic count_tokens is an estimate here. Without decoded dimensions or
// duration, use a stable allowance for a media block in any transport encoding.
function estimateAnthropicInputTokens(payload) {
  let characters = JSON.stringify(payload.tools || []).length;
  let mediaTokens = 0;
  function content(value) {
    if (Array.isArray(value)) {
      for (const block of value) content(block);
    } else if (value?.type === 'tool_result') {
      characters += String(value.tool_use_id || '').length + 8;
      content(value.content);
    } else if (value && ['image', 'document', 'video', 'audio'].includes(value.type)) {
      if (value.source?.type === 'text') characters += String(value.source.data || '').length;
      else if (value.source?.type === 'content') content(value.source.content);
      else mediaTokens += 1024;
    } else if (value != null) {
      characters += typeof value === 'string' ? value.length : JSON.stringify(value).length;
    }
  }
  content(payload.system);
  for (const message of Array.isArray(payload.messages) ? payload.messages : []) {
    characters += String(message?.role || '').length + 4;
    content(message?.content);
  }
  return Math.max(1, Math.ceil(characters / 4) + mediaTokens);
}

module.exports = { estimateAnthropicInputTokens };

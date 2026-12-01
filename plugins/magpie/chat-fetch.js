'use strict';

const { normalizeChatAsync, finalizeModelResultAsync, chatResponse } = require('../../src/protocol');
const { chatCompletionEvents } = require('../../src/sse-emitters');
const { clientError, cooldownSeconds } = require('../../src/client-error');
const { quotaReserveResponse } = require('./admission-response');
const { CAPTURED_IMAGE_MODEL } = require('../../src/image-model-config');
const { GENERATE, EDIT, readImageRequest, imageResponse } = require('./image-route');

// Only Magpie's selected chat request reaches the embedded executor. The input
// URL is a host route, never a destination to forward with account credentials.
function createChatFetch(routing, getAuth, schemaPool) {
  return async (input, init) => {
    const startedAt = Date.now();
    const request = new Request(input, init);
    let model = '';
    const options = { signal: request.signal, pool: schemaPool };
    try {
      const path = new URL(request.url).pathname;
      if (request.method === 'POST' && (path === GENERATE || path === EDIT)) {
        const image = await readImageRequest(request, path);
        model = image.model;
        return imageResponse(await routing.dispatch(getAuth, request.headers, image, model, {
          signal: request.signal, startedAt, imagePath: path,
        }));
      }
      if (request.method !== 'POST' || path !== '/v1/chat/completions') {
        return Response.json({ error: { code: 'unsupported_plugin_route' } }, { status: 404 });
      }
      let payload;
      try { payload = await request.json(); }
      catch {
        request.signal.throwIfAborted();
        return Response.json({ error: { code: 'invalid_json' } }, { status: 400 });
      }
      if (!payload || !Array.isArray(payload.messages) || typeof payload.model !== 'string' || !payload.model) {
        return Response.json({ error: { code: 'invalid_chat_request' } }, { status: 400 });
      }
      model = payload.model;
      if (model === CAPTURED_IMAGE_MODEL) {
        return Response.json({ error: { code: 'image_only_model', message: '该模型使用图片生成接口。' } }, { status: 400 });
      }
      const normalized = await normalizeChatAsync(payload, options);
      const result = await routing.dispatch(getAuth, request.headers, normalized, payload.model, { signal: request.signal, startedAt });
      const body = chatResponse(payload.model, await finalizeModelResultAsync(normalized, result, options));
      if (!normalized.stream) return Response.json(body);
      const events = chatCompletionEvents(body, { includeUsage: true });
      const encoder = new TextEncoder();
      return new Response(new ReadableStream({
        pull(controller) {
          const event = events.next();
          if (event.done) controller.close();
          else controller.enqueue(encoder.encode(event.value));
        },
        cancel() { events.return(); }
      }), { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' } });
    } catch (error) {
      request.signal.throwIfAborted();
      const reserve = quotaReserveResponse(error, model);
      if (reserve) return reserve;
      const retry = cooldownSeconds(error);
      const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
      const detail = status === 500 ? { code: 'plugin_error', message: 'AGY 处理请求失败' } : clientError(error);
      // The native login represents a pool, not one Google account. Magpie's
      // standard error classifier scopes a named rate/quota limit to its model,
      // so an exhausted Gemini pool cannot rest the independent Claude/GPT one.
      if (status === 429 && model) detail.message = `Model ${model}: ${detail.message}`;
      return Response.json({ error: detail }, {
        status, headers: retry ? { 'retry-after': String(retry) } : {}
      });
    }
  };
}

module.exports = { createChatFetch };

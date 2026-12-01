'use strict';

const { normalizeChatAsync, finalizeModelResultAsync, chatResponse } = require('../../src/protocol');
const { chatCompletionEvents } = require('../../src/sse-emitters');
const { clientError, cooldownSeconds } = require('../../src/client-error');
const { quotaReserveResponse } = require('./admission-response');
const { CAPTURED_IMAGE_MODEL } = require('../../src/image-model-config');
const { GENERATE, EDIT, readImageRequest, imageResponse } = require('./image-route');
const { requirePoolLogin } = require('./pool-identity');
const { readBody, bodyBudget, mediaAdmission, chatBodyLimit } = require('./request-body');

// Only Magpie's selected chat request reaches the embedded executor. The input
// URL is a host route, never a destination to forward with account credentials.
function createChatFetch(routing, getAuth, schemaPool) {
  return async (input, init) => {
    const startedAt = Date.now();
    const callerSignal = init?.signal ?? input?.signal;
    const signal = callerSignal && routing.signal ? AbortSignal.any([callerSignal, routing.signal]) : callerSignal || routing.signal;
    let model = '';
    const options = { signal, pool: schemaPool };
    const bodyLease = bodyBudget.reservation(3);
    let editLease;
    try {
      const path = new URL(input?.url || input).pathname;
      const method = (init?.method || input?.method || 'GET').toUpperCase();
      if (method !== 'POST' || ![GENERATE, EDIT, '/v1/chat/completions'].includes(path)) {
        return Response.json({ error: { code: 'unsupported_plugin_route' } }, { status: 404 });
      }
      await requirePoolLogin(getAuth);
      signal?.throwIfAborted();
      const request = new Request(input, { ...init, signal });
      if (path === GENERATE || path === EDIT) {
        if (path === EDIT) editLease = await mediaAdmission.acquire(request.signal);
        const image = await readImageRequest(request, path, { reserveBodyBytes: bodyLease.reserve, reserveMediaBytes: editLease?.reserve });
        model = image.model;
        return imageResponse(await routing.dispatch(getAuth, request.headers, image, model, {
          signal: request.signal, startedAt, imagePath: path,
        }));
      }
      const payload = await readBody(request, { limit: chatBodyLimit, reserveBytes: bodyLease.reserve,
        sizeCode: 'request_too_large', invalidCode: 'invalid_json' });
      if (!payload || !Array.isArray(payload.messages) || typeof payload.model !== 'string' || !payload.model) {
        return Response.json({ error: { code: 'invalid_chat_request' } }, { status: 400 });
      }
      model = payload.model;
      if (model === CAPTURED_IMAGE_MODEL) {
        return Response.json({ error: { code: 'image_only_model', message: '该模型使用图片生成接口。' } }, { status: 400 });
      }
      const normalized = await normalizeChatAsync(payload, options);
      const body = await routing.dispatch(getAuth, request.headers, normalized, payload.model, {
        signal: request.signal, startedAt,
        finalize: async result => {
          if (!normalized.tools.length && result.toolCalls?.length) {
            throw Object.assign(new Error('模型请求了客户端未提供的工具。'), { code: 'invalid_tool_call', status: 502 });
          }
          return chatResponse(payload.model, await finalizeModelResultAsync(normalized, result, options));
        },
      });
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
      signal?.throwIfAborted();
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
    } finally {
      editLease?.release();
      bodyLease.release();
    }
  };
}

module.exports = { createChatFetch };

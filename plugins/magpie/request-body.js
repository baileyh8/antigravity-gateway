'use strict';

const { ByteBudget } = require('../../src/resource-budget');
const { MediaAdmission, positiveInteger } = require('../../src/media-admission');

// Magpie can construct multiple login loaders in one process. Reservations
// must be shared across them, including multipart reads started before dispatch.
const mediaAdmission = new MediaAdmission();
const bodyBudget = new ByteBudget(positiveInteger(process.env.ANTIGRAVITY_GATEWAY_REQUEST_MEMORY_BYTES, 384 * 1024 * 1024));
const chatBodyLimit = positiveInteger(process.env.ANTIGRAVITY_GATEWAY_BODY_LIMIT, 64 * 1024 * 1024);

async function readBody(request, { multipart = false, limit, sizeCode, invalidCode, reserveBytes }) {
  const tooLarge = () => Object.assign(new Error('请求体超过传输上限。'), { status: 413, code: sizeCode });
  if (Number(request.headers.get('content-length')) > limit) throw tooLarge();
  request.signal.throwIfAborted();
  let received = 0;
  let readError;
  const stream = request.body?.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      try {
        received += chunk.byteLength;
        if (received > limit) throw tooLarge();
        reserveBytes?.(chunk.byteLength);
        controller.enqueue(chunk);
      } catch (error) {
        readError = error;
        throw error;
      }
    },
  }), { signal: request.signal });
  try {
    const body = new Response(stream, { headers: request.headers });
    return multipart ? await body.formData() : await body.json();
  } catch {
    request.signal.throwIfAborted();
    if (readError) throw readError;
    throw Object.assign(new Error(multipart ? '无法读取参考图表单。' : '无法读取 JSON 请求。'), { status: 400, code: invalidCode });
  }
}

module.exports = { readBody, bodyBudget, mediaAdmission, chatBodyLimit };

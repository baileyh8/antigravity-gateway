'use strict';

const { CAPTURED_IMAGE_MODEL, IMAGE_ASPECT_RATIOS } = require('../../src/image-model-config');
const { DEFAULT_MEDIA_LIMIT } = require('../../src/multimedia');

const GENERATE = '/v1/images/generations';
const EDIT = '/v1/images/edits';
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
const allowedFields = new Set(['model', 'prompt', 'n', 'size', 'aspect_ratio', 'response_format', 'quality', 'background', 'output_format']);

function grantedImage(entry) {
  return entry.supportedModels?.has(CAPTURED_IMAGE_MODEL) === true &&
    entry.provider.imageModelCatalog?.().includes(CAPTURED_IMAGE_MODEL) === true;
}

function invalid(code, message, status = 400) {
  return Object.assign(new Error(message), { status, code });
}

function requestedRatio(value) {
  if (value == null || value === 'auto' || value === '') return '1:1';
  if (IMAGE_ASPECT_RATIOS.includes(value)) return value;
  const match = typeof value === 'string' && /^(\d{1,5})x(\d{1,5})$/i.exec(value);
  if (match && +match[1] > 0 && +match[2] > 0) {
    const exact = IMAGE_ASPECT_RATIOS.find(ratio => {
      const [w, h] = ratio.split(':');
      return match[1] * h === match[2] * w;
    });
    if (exact) return exact;
  }
  throw invalid('unsupported_image_size', '请选择支持的宽高比 ' + IMAGE_ASPECT_RATIOS.join('、'));
}

async function readBody(request, multipart) {
  const limit = multipart ? DEFAULT_MEDIA_LIMIT + 1024 * 1024 : 1024 * 1024;
  const tooLarge = () => invalid('image_request_too_large', '生图请求超过传输上限。', 413);
  if (Number(request.headers.get('content-length')) > limit) throw tooLarge();
  let bytes = 0;
  const stream = request.body?.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > limit) throw tooLarge();
      controller.enqueue(chunk);
    },
  }));
  const body = new Response(stream, { headers: request.headers });
  try { return await (multipart ? body.formData() : body.json()); }
  catch {
    request.signal.throwIfAborted();
    if (bytes > limit) throw tooLarge();
    throw multipart ? invalid('invalid_multipart', '无法读取参考图表单。') : invalid('invalid_json', '无法读取生图请求。');
  }
}

async function imageForm(request) {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('multipart/form-data')) {
    throw invalid('invalid_multipart', '参考图编辑需要 multipart/form-data。');
  }
  const form = await readBody(request, true);
  const images = [];
  const fields = Object.create(null);
  let bytes = 0;
  for (const [key, value] of form) {
    if (typeof value === 'string' && !['image', 'image[]', 'images[]', 'mask', 'markup'].includes(key)) {
      fields[key] = value;
      continue;
    }
    if (!['image', 'image[]', 'images[]'].includes(key) || !imageTypes.has(value.type) || !value.size) {
      throw invalid('unsupported_image_reference', '编辑支持 PNG、JPEG、WebP 参考图。');
    }
    if (images.length >= 3) throw invalid('too_many_reference_images', '参考图最多 3 张。');
    bytes += value.size;
    if (bytes > DEFAULT_MEDIA_LIMIT) throw invalid('media_total_too_large', '参考图总量超过传输上限。', 413);
    const raw = Buffer.from(await value.arrayBuffer());
    if (imageType(raw) !== value.type) throw invalid('invalid_image_reference', '参考图内容与声明的图片格式不符。');
    images.push({ mimeType: value.type, data: raw.toString('base64') });
  }
  if (!images.length) throw invalid('image_reference_missing', '编辑请求缺少参考图。');
  return { fields, images };
}

async function readImageRequest(request, path) {
  let fields, images = [];
  if (path === EDIT) ({ fields, images } = await imageForm(request));
  else {
    fields = await readBody(request, false);
  }
  if (fields?.model !== CAPTURED_IMAGE_MODEL) throw invalid('unsupported_image_model', '请选择 AGY 已开放的生图模型。');
  if (typeof fields.prompt !== 'string' || !fields.prompt.trim()) throw invalid('image_prompt_missing', '生图请求缺少 prompt。');
  if (fields.n != null && fields.n !== '1' && fields.n !== 1) throw invalid('unsupported_image_count', '每个请求支持生成一张图。');
  if (Object.keys(fields).some(key => !allowedFields.has(key)) ||
      (fields.response_format && fields.response_format !== 'b64_json') ||
      [fields.quality, fields.background, fields.output_format].some(value => value != null && value !== '' && value !== 'auto')) {
    throw invalid('unsupported_image_parameter', '该生图模型支持提示词、宽高比和参考图，其他图像选项请使用自动。');
  }
  const aspectRatio = requestedRatio(fields.aspect_ratio ?? fields.size);
  if (fields.aspect_ratio && fields.size && fields.size !== 'auto' && requestedRatio(fields.size) !== aspectRatio) {
    throw invalid('conflicting_image_size', 'size 与 aspect_ratio 指定了不同的宽高比。');
  }
  return { model: fields.model, prompt: fields.prompt.trim(), aspectRatio, images };
}

function imageType(head) {
  if (head.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (head[0] === 255 && head[1] === 216 && head[2] === 255) return 'image/jpeg';
  if (head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return '';
}

function validateImageResult(result) {
  // Check the prefix without decoding/copying an entire generated image.
  const data = result?.data;
  if (typeof data === 'string' && data.length >= 16 && data.length <= Math.ceil(DEFAULT_MEDIA_LIMIT / 3) * 4) {
    const head = Buffer.from(data.slice(0, 16), 'base64');
    if (imageTypes.has(result.mimeType) && imageType(head) === result.mimeType &&
        data.length % 4 === 0 && /^[a-z0-9+/]*={0,2}$/i.test(data)) return result;
  }
  throw invalid('invalid_image_output', '生图响应缺少有效的图像数据。', 502);
}

function imageResponse(result) {
  return Response.json({ created: Math.floor(Date.now() / 1000),
    data: [{ b64_json: result.data, media_type: result.mimeType }],
    ...(result.usage ? { usage: result.usage } : {}) });
}

module.exports = { GENERATE, EDIT, grantedImage, readImageRequest, validateImageResult, imageResponse };

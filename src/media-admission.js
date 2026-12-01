'use strict';

const { Semaphore } = require('./admission-control');
const { ByteBudget } = require('./resource-budget');
const { MultimediaError } = require('./multimedia');

function hasMedia(normalized) {
  return normalized.messages?.some(message => message.parts?.some(part =>
    part?.type === 'media' || (part?.type === 'tool_result' && part.media?.length)));
}

function positiveInteger(value, fallback) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

class MediaAdmission {
  constructor() {
    this.slots = new Semaphore(positiveInteger(process.env.ANTIGRAVITY_GATEWAY_MEDIA_CONCURRENCY, 4));
    this.bytes = new ByteBudget(positiveInteger(process.env.ANTIGRAVITY_GATEWAY_RESOLVED_MEDIA_MEMORY_BYTES, 512 * 1024 * 1024));
  }
  async acquire(signal) {
    const releaseSlot = await this.slots.acquire(signal);
    // Original bytes, base64 and the outbound representation may coexist.
    const lease = this.bytes.reservation(4);
    return {
      reserve(bytes) {
        try { lease.reserve(bytes); }
        catch (error) { throw new MultimediaError(error.message, { code: error.code, status: error.status }); }
      },
      release() { lease.release(); releaseSlot(); },
    };
  }
}

module.exports = { MediaAdmission, hasMedia, positiveInteger };

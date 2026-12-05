"use strict";
const path = require("node:path");
const { JsonSnapshot, object } = require("../../src/json-snapshot");

class AccountNotes {
  constructor(configDir) {
    this.snapshot = new JsonSnapshot(path.join(configDir, "account-notes.json"));
  }

  read() {
    return this.snapshot.read(state => object(state) && state.version === 1 && object(state.notes)
      && Object.values(state.notes).every(value => typeof value === "string" && value.length <= 500),
    { version: 1, notes: {} });
  }

  set(id, text, previous) {
    if (typeof text !== "string" || text.length > 500 || typeof previous !== "string") {
      throw Object.assign(new Error("备注最多 500 个字符。"), { status: 400 });
    }
    const state = this.read();
    const current = Object.hasOwn(state.notes, id) ? state.notes[id] : "";
    if (current !== previous) {
      throw Object.assign(new Error("备注已被修改，请重新打开账号页后编辑。"), { status: 409 });
    }
    const value = text.trim();
    if (current === value) return value;
    if (value) Object.defineProperty(state.notes, id, { value, enumerable: true, configurable: true });
    else delete state.notes[id];
    this.snapshot.write(state);
    return value;
  }
}
module.exports = { AccountNotes };

import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { createRuntime } = require("./runtime");
const { createMagpieProvider } = require("./provider");
const { loginMethods } = require("./login");
const { startManagement } = require("./management");
let instance;
export const AgyEmbedded = async (_input, options = {}) => {
  const getRuntime = () =>
    (instance ??= createRuntime(options).catch((error) => {
      instance = null;
      throw error;
    }));
  const runtime = await getRuntime();
  await startManagement(runtime, options);
  return createMagpieProvider(getRuntime, loginMethods(getRuntime, options));
};

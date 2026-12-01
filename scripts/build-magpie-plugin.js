"use strict";
// Create a self-contained plugin staging directory. npm pack bundles the exact
// installed production dependencies, including their license files.
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const destination = process.argv[2] && path.resolve(process.argv[2]);
if (!destination || fs.existsSync(destination))
  throw new Error("请指定尚不存在的安装包暂存目录");
require("./verify-native-package").verifyNativePackage(root);
fs.mkdirSync(destination, { recursive: true });
for (const name of ["src", "native/bin", "native/GO-LICENSE", "node_modules", "plugins/magpie"]) {
  fs.cpSync(path.join(root, name), path.join(destination, name), {
    recursive: true,
    filter: (source) => !source.endsWith(".DS_Store"),
  });
}
fs.rmSync(path.join(destination, "plugins/magpie/tests"), { recursive: true });
// Historical .53 companion-host sources are retained in Git, not installed.
fs.rmSync(path.join(destination, "plugins/magpie/patches"), { recursive: true, force: true });
fs.rmSync(path.join(destination, "plugins/magpie/account-routing.js"), { force: true });
fs.copyFileSync(
  path.join(root, "plugins/magpie/package.json"),
  path.join(destination, "package.json"),
);
fs.copyFileSync(path.join(root, "LICENSE"), path.join(destination, "LICENSE"));
fs.copyFileSync(
  path.join(root, "plugins/magpie/README.md"),
  path.join(destination, "README.md"),
);
fs.writeFileSync(
  path.join(destination, "NOTICE.md"),
  "Based on LeeFeee/antigravity-gateway, maintained by Bailey. Original MIT attribution is preserved in LICENSE.\n" +
    "StraviaPlatform was studied for interface design. No Stravia source is included.\n",
);
console.log(destination);

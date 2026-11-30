(async () => {
  try {
    await magpie.ready;
    const options = await magpie.options.get();
    location.replace(
      magpie.service || "http://127.0.0.1:" + (options.port || 19879) + "/",
    );
  } catch {
    document.querySelector("#status").textContent =
      "无法连接 AGY，请检查插件状态和管理端口。";
  }
})();

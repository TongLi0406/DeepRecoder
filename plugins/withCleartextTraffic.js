const { withAndroidManifest } = require("expo/config-plugins");

// 允许 HTTP 明文请求，用于连接局域网内自建的模型服务（llama-server、Ollama 等）。
// Android 9+ 默认禁止明文 HTTP，未开启时手机会直接拒绝访问 http://内网IP。
module.exports = function withCleartextTraffic(config) {
  return withAndroidManifest(config, (cfg) => {
    const application = cfg.modResults.manifest.application?.[0];
    if (application) {
      application.$["android:usesCleartextTraffic"] = "true";
    }
    return cfg;
  });
};

import { parseArgs } from "node:util";
import { FileUploads } from "./file-upload.mjs";
import { discoverRuntime } from "./runtime-client.mjs";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  "profile-id": { type: "string" }, "page-url": { type: "string" }, selector: { type: "string" },
  file: { type: "string", multiple: true }, "grant-id": { type: "string" },
  "metadata-reviewed": { type: "boolean", default: false },
} });
let runtime;
try {
  const service = new FileUploads({ status: async profileId => {
    runtime ??= (await discoverRuntime({ launchIfMissing: false })).client;
    return runtime.call("browser.status", { profileId });
  } });
  let result;
  if (positionals[0] === "authorize") {
    result = await service.authorize({ profileId: values["profile-id"], pageUrl: values["page-url"],
      selector: values.selector, files: values.file, metadataReviewed: values["metadata-reviewed"] });
  } else if (positionals[0] === "upload") {
    result = await service.upload({ profileId: values["profile-id"], grantId: values["grant-id"] });
  } else {
    throw Error("用法：authorize --profile-id 账号 --page-url 网页 --selector 输入框 --file 源文件；或 upload --profile-id 账号 --grant-id 授权编号");
  }
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
} catch (error) {
  console.error(error.message.replace(/wss?:\/\/\S+/gi, "[本机浏览器连接]"));
  process.exitCode = 1;
} finally {
  runtime?.close();
}

"use strict";
(() => {
  const field = document.getElementById("export-field");
  if (!field) return;
  const preview = document.getElementById("export-value");
  const status = document.getElementById("field-status");
  const copy = document.getElementById("copy-field");
  const download = document.getElementById("export-field-file");
  const labels = {name:"名称",value:"实际值",domain:"所属网站",path:"适用路径",expires:"到期时间（原始数值）",
    httpOnly:"仅网络请求可读取",secure:"仅加密连接可发送",sameSite:"跨站发送规则",partitionKey:"分区键"};
  let fields = null;
  const serialize = value => typeof value === "string" ? value : JSON.stringify(value);
  function refresh() {
    preview.value = serialize(fields[field.value]);
    status.textContent = "";
  }
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      status.textContent = "已复制。";
    } catch {
      status.textContent = "浏览器未允许剪贴板写入，请选中文字后复制。";
    }
  }
  document.querySelectorAll('input[name="record"]').forEach(radio => {
    radio.addEventListener("change", () => {
      fields = JSON.parse(radio.dataset.fields);
      field.replaceChildren();
      Object.keys(fields).forEach(key => {
        const option = document.createElement("option");
        option.value = key;
        option.textContent = labels[key] || key + "（原始字段）";
        field.append(option);
      });
      field.value = Object.hasOwn(fields,"value") ? "value" : Object.keys(fields)[0];
      field.disabled = copy.disabled = download.disabled = false;
      document.getElementById("selected-record").textContent = radio.dataset.title;
      refresh();
    });
  });
  document.querySelectorAll(".copy-value").forEach(button => {
    button.addEventListener("click", () => {
      const parent = button.closest("td") || button.closest(".storage-row");
      void copyText(parent.querySelector("textarea").value);
    });
  });
  field.addEventListener("change", refresh);
  copy.addEventListener("click", () => void copyText(preview.value));
  download.addEventListener("click", () => {
    const value = serialize(fields[field.value]);
    const url = URL.createObjectURL(new Blob([value],{type:"text/plain;charset=utf-8"}));
    const link = document.createElement("a");
    link.href = url;
    link.download = "网站数据-" + field.value.replace(/[^a-zA-Z0-9_-]/g,"_") + ".txt";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url),1000);
    status.textContent = "已交给浏览器下载；文件只包含选中字段的实际值。";
  });
})();

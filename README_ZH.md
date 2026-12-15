# Gemini Chat Exporter（免费纯本地版）

[English Documentation (README.md)](./README.md)

一款**永久免费、完全开源、零外部依赖、纯本地运行**的 Google Gemini 对话导出与历史管理 Chrome 扩展（Manifest V3）：支持**当前对话一键导出/复制 Markdown**、**全量历史极速并发批量导出（ZIP 打包 + 防重复增量）**以及**带二次安全确认的批量清理旧对话**。

无订阅、无数量限制、无外部服务器、无需打包构建，下载即可直接加载使用。

---

## 核心功能

### 1. 当前对话一键导出 & 复制（Popup 弹窗）
- 点击工具栏图标，一键将当前打开的 Gemini 对话下载为 `.md` 文件，或直接复制干净的 Markdown 到剪贴板。
- 自动向上滚动加载超长对话顶部被懒加载隐藏的历史消息。
- 无需刷新已打开的 Gemini 页面，自动按需注入脚本。

### 2. 历史对话全量拉取 & 极速批量导出（Options 批量中心）
- **分页全量拉取**：突破浏览器后台标签页滚动节流限制，快速拉取全部历史对话（合并置顶 + 近期 + 当前活跃对话，支持 `/u/N/` 多账号与多标签页下拉切换）。
- **⚡ 极速并发直拉（默认 3 路并发，可调 1～5 路）**：
  - 直接在同源会话中拉取服务端原生 Markdown，无需逐页跳转刷新，几十上百条对话十几秒即可全部导出完成；
  - 遇到特殊格式对话自动无缝回退到页面 DOM 渲染提取，保证零漏导。
- **防重复增量导出**：本地持久化记录已导出的对话 ID，下次扫描自动跳过已导出项（支持 JSON 备份/导入与单条重置），非常适合 Obsidian 用户定期增量备份。
- **内置纯 JS ZIP 打包器**：无需任何外部库，将批量导出的 Markdown 合并为单个标准 UTF-8 `.zip` 下载（也支持按独立 `.md` 文件下载到指定子目录）；中途点击停止也会自动打包保存已完成部分。

### 3. 批量清理旧对话（防误删保护）
- **留新清旧快捷工作流**：按 Gemini 原始侧边栏顺序排列，支持 **「保留前 N 条，勾选其余旧对话」** 与 **「全选已导出」**，方便先批量导出备份、再一键清理云端旧历史。
- **输入 `DELETE` 二次安全确认**：弹窗展示待删条数、标题预览，若包含尚未备份的对话会醒目黄色预警，必须手动输入全大写 `DELETE` 才解锁永久删除按钮。

### 4. Obsidian 友好格式
- 可选自动生成 **YAML Frontmatter**（`title`、`id`、`url`、`source`、`messages`、`exported_at`、`tags`）。
- 完整保留代码块语言标签（自动去除 `Copy code` 按钮杂音）、GFM 表格、KaTeX 数学公式、多级列表、引用块，以及可选保留 **Gemini 思考过程**（`> [!abstract]-` 折叠块）。
- 支持自定义角色标题样式（`## You / ## Gemini`、`# You / # Gemini`、Obsidian Callout）与文件名模板（`{date}_{title}`、`{datetime}_{title}`、`{title}_{id}`）。

---

## 隐私与安全说明

- **100% 本地处理**：所有对话解析、Markdown 格式化、ZIP 打包与历史记录均在你的浏览器本地完成。
- **零外部请求**：扩展仅在 `https://gemini.google.com/*` 同源范围内工作，不向任何第三方服务器发送数据，无统计、无遥测。
- **零第三方依赖**：全部代码为原生 HTML / CSS / JavaScript，无构建混淆，几分钟即可审计全部源码。

---

## 安装步骤（30 秒装好）

1. 克隆或下载本仓库到本地：
   ```bash
   git clone https://github.com/ryviuszero/gemini-chat-exporter.git
   ```
2. 在 Chrome 地址栏打开 `chrome://extensions/`。
3. 打开右上角的 **开发者模式（Developer mode）** 开关。
4. 点击左上角 **加载已解压的扩展程序（Load unpacked）**，选择 `gemini-chat-exporter` 文件夹即可。
5. 打开 [https://gemini.google.com](https://gemini.google.com)，点击工具栏扩展图标即可一键导出当前对话，或进入 **批量导出中心** 管理全部历史。

---

## 免责声明与开源协议

本项目为独立开源工具，与 Google 无任何官方关联。由于依赖 Gemini 网页端前端结构与内部接口，若后续 Google 更新页面结构导致适配问题，欢迎提交 Issue 或 Pull Request 共同维护。

采用 [MIT License](./LICENSE) 开源协议。

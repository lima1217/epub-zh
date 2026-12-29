# epub-zh Web（纯静态 EPUB 翻译站）

面向公网发布的 **100% 纯静态、零后端** 英文 EPUB 电子书翻译网站，所有重要数据仅留在用户浏览器本地：

- **零服务端、零边缘函数、零数据库**：无需任何后端运行环境或环境变量。
- **纯浏览器本地处理**：EPUB 解包、跳过参考文献/索引、双语/仅中文回填、OPF/NCX 元数据改写与重新打包全部在浏览器内完成。
- **隐私数据留在本地**：API Key 仅保存在 `localStorage`，EPUB 原件、章节断点与译好的成品书仅保存在浏览器 `IndexedDB`，大模型请求由浏览器直连用户配置的 OpenAI 兼容接口。

> 小宇宙播客字幕与 YouTube 字幕受云机房 IP 风控限制，继续保留在本机命令行版 `epub-zh serve` 中使用。

## 本地开发与测试

```bash
cd web-app
npm install
npm test        # 运行单元测试
npm run build   # TypeScript 类型检查 + Vite 生产构建
npm run dev     # 本地开发预览
```

## 发布到 Cloudflare Pages 并绑定域名

1. 将当前仓库推送到 GitHub。
2. 在 Cloudflare Dashboard 进入 **Workers & Pages → Create → Pages → Connect to Git**，关联仓库。
3. 构建配置：
   - **Root directory**：`web-app`
   - **Build command**：`npm run build`
   - **Build output directory**：`dist`
4. 进入已创建的 Pages 项目 → **Custom domains → Set up a custom domain**，绑定托管在 Cloudflare 的自定义域名即可自动签发 HTTPS 证书。

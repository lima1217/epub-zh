# epub-zh Web（Cloudflare Pages 本地隐私版）

面向公网发布的网页版工作台，保留 **EPUB 翻译**、**小宇宙播客字幕**、**YouTube 字幕** 三个功能，并保证**所有重要数据留在用户浏览器本地，服务端零存储**：

- **EPUB 翻译**：100% 浏览器本地解包/翻译/打包，API Key 存在 `localStorage`，电子书原件、章节断点与译好的 EPUB 存在 `IndexedDB`，大模型请求由浏览器直连用户配置的 OpenAI 兼容接口。
- **小宇宙 / YouTube 字幕**：仅通过同项目内的无状态 Cloudflare Pages Functions（`functions/api/`）解决浏览器 CORS 限制，所有响应带 `Cache-Control: no-store`，不保存账号、令牌或字幕；小宇宙支持在前端导入 `token.json` 或 `x-jike-access-token`（仅存在本机 `localStorage`），并提供边缘节点连通性检测；抓取到的字幕存在本机 `IndexedDB`。

## 本地开发与测试

```bash
cd web-app
npm install
npm test            # 运行单元测试
npm run build       # 类型检查（前端 + Functions）+ 生产构建
npm run pages:dev   # 本地启动 Cloudflare Pages + Functions 完整联调
```

## 发布到 Cloudflare Pages 并绑定域名

### 方式一：关联 Git 仓库自动发布（推荐）

1. 将当前仓库推送到 GitHub / GitLab。
2. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**，选择你的仓库。
3. 构建配置填写：
   - **Root directory (advanced)**：`web-app`
   - **Build command**：`npm run build`
   - **Build output directory**：`dist`
   - 环境变量无需配置（服务端零密钥、零数据库）。
4. 点击 **Save and Deploy**，Cloudflare 会自动部署静态资源以及 `web-app/functions/` 下的无状态边缘接口。

### 方式二：本机命令行直接发布（Wrangler）

```bash
cd web-app
npx wrangler login
npm run pages:deploy
```

首次部署时会提示创建名为 `epub-zh` 的 Pages 项目（对应 `wrangler.toml`）。

### 绑定你托管在 Cloudflare 的域名

1. 进入刚创建好的 Cloudflare Pages 项目 → **Custom domains** → **Set up a custom domain**。
2. 输入要绑定的域名（如 `epub.yourdomain.com` 或根域名 `yourdomain.com`）。
3. 因为你的域名已经在同一个 Cloudflare 账号下，Cloudflare 会自动添加 DNS CNAME 记录并签发 HTTPS 证书，约 1 分钟内生效。

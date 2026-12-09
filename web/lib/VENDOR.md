# Vendored frontend runtime

本项目前端零构建，Preact / htm 直接以 ESM 形式放在 `web/lib/`，不进入 `package.json` 依赖。

| 文件 | 来源 | 版本 | 许可证 |
| --- | --- | --- | --- |
| `preact.mjs` | `preact/dist/preact.module.js` | 10.29.8 | MIT |
| `preact-hooks.mjs` | `preact/hooks/dist/hooks.module.js`（仅把 `from "preact"` 改为 `from "./preact.mjs"`） | 10.29.8 | MIT |
| `htm.mjs` | `htm/dist/htm.module.js` | 3.1.1 | Apache-2.0 |

- Preact: https://github.com/preactjs/preact
- htm: https://github.com/developit/htm

升级方式：

```bash
npm install --no-save --package-lock=false preact@10 htm@3
cp node_modules/preact/dist/preact.module.js web/lib/preact.mjs
cp node_modules/preact/hooks/dist/hooks.module.js web/lib/preact-hooks.mjs
cp node_modules/htm/dist/htm.module.js web/lib/htm.mjs
sed -i '' 's/from"preact"/from".\/preact.mjs"/' web/lib/preact-hooks.mjs
sed -i '' '/sourceMappingURL/d' web/lib/preact.mjs web/lib/preact-hooks.mjs web/lib/htm.mjs
```

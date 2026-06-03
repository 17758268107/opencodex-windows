# cu-v2 选型建议与迁移路径

> 目标：用 **不用 OS 级输入注入** 的方案替代 `src/cu/actions.ts` 里基于
> `User32 SendInput` 的鼠标/键盘模拟。新方案需稳定、可观测、跨场景。

## 1. 三个 PoC 的对比

| 维度 | A. UIA 控件树 | B. Playwright 浏览器 | C. Chrome 扩展 |
|------|---------------|----------------------|----------------|
| 适用面 | 全 Windows 桌面 | 仅浏览器 | 任意用户打开的浏览器 |
| 注入输入 | ❌ 不需要 | ❌ 不需要 | ❌ 不需要 |
| 操作粒度 | 控件 (name/role/autoId) | 元素 (selector/坐标) | 元素 (ref/selector) |
| 可观测 | 控件树 JSON | a11y snapshot + DOM | a11y tree + ref map |
| 跨平台 | ❌ Windows only | ✅ Chromium/Firefox/WebKit | ⚠️ 需要每个浏览器一套 |
| 部署成本 | 低 (走 PowerShell) | 中 (playwright-core + 浏览器二进制) | 高 (装扩展 + 注册 native host) |
| 反自动化绕过 | ✅ 走 UI Automation 不会触发"被检测" | ⚠️ 走 CDP，能被检测 | ✅ 走用户真实浏览器 |
| 凭据/Cookie 复用 | ❌ 无 | ❌ 需登录 | ✅ 直接复用 |
| 截图稳定性 | 一般（OS 缩放敏感） | 高（统一视口） | 高（真实页面） |
| 失败回退 | 再回 SendInput 即可 | 可降级到坐标 | 需扩展开启 |

## 2. 推荐方案：主 **B** + 辅 **A**

**首选 Playwright (B)** 作为 `cu/actions.ts` 的替代：

- Codex/Anthropic 80% 真实 Computer-Use 任务都在浏览器里；
- `playwright-core` 已经是 Node 原生库，跟项目里现有的 `@modelcontextprotocol/sdk` 一样无外部依赖问题；
- 完全不调用 `User32 SendInput`，没有任何"被反作弊/被焦点抢占"问题；
- 内置 `page.accessibility.snapshot()` 直接给出标准 a11y 树，**比 UIA 树更易序列化**给 LLM；
- 写一次 API，所有 OS 通用，未来回到 macOS 也零成本。

**保留 UIA (A) 作为兜底**：

- 当目标不是浏览器（Notepad、Outlook、Settings、远程桌面、本地 App）时，
  Playwright 完全无能为力。UIA 在这些场景是 Windows 唯一靠谱的非注入方案。
- UIA 也保留截图坐标系 → 控件名的映射能力，让坐标类模型也能被"翻译"成稳定操作。

**C 暂不采用**：

- 需要用户手动安装扩展 + 在注册表写 native messaging host，对 PowerShell-自动化脚本不友好；
- MV3 service worker 在 Chrome 闲置时会休眠，长时间 Computer-Use session 不可靠；
- 跨 Chromium / Edge / Firefox 需要三套扩展，运维成本远高于 PoC 看起来的简单；
- 真正的价值是"复用用户登录态"，但这跟 `opencodex` 的代理转发模型（API key 中转）冲突。

## 3. 迁移路径

### 阶段 0（已完成）：PoC 文件落地
- `src/cu-v2/cu-v2-uia.ts` —— UIA 控件树
- `src/cu-v2/cu-v2-playwright.ts` —— Playwright driver
- `src/cu-v2/extension/*` —— 扩展 PoC（暂不投产）

### 阶段 1：引入 cu-v2 命名空间，**保留旧 cu/actions.ts**（兼容期）
1. `npm i playwright-core`（不引全套 `playwright`，避免下载浏览器二进制；
   用户自备 Chromium 或由 opencodex 在 `startup.ps1` 里下载一次）。
2. 新增 `src/cu-v2/dispatcher.ts`：
   - 输入仍是 Codex 那种 `click(123, 456) / type("hi") / key("Enter")`；
   - 按 URL 前缀路由：浏览器 → Playwright，本地 App → UIA，**未命中** → 回退旧 SendInput；
   - 这样老调用点（`proxy/translator.ts`）零修改。
3. 加环境变量 `OPENCODEX_CU_BACKEND = "auto" | "playwright" | "uia" | "sendinput"`：
   - 默认 `auto`，即新方案；
   - 用户可显式切回旧实现做 A/B 比对。

### 阶段 2：抽象统一接口
- 把 `cu/actions.ts` 的 `ActionPerformer` 抽出 `interface CuBackend { click, type, key, scroll, windows, focus, snapshot }`；
- `cu-v2/playwright` 和 `cu-v2/uia` 各自实现一份；
- `proxy/translator.ts` 仅依赖接口，由 dispatcher 注入。

### 阶段 3：去掉旧实现
- 当 `OPENCODEX_CU_BACKEND=sendinput` 路径连续 30 天无 issue 后，
  把 `cu/actions.ts` 标记 deprecated，下个 major 删除。

## 4. 风险与回退
- Playwright 找不到本地 Chromium → 在 `startup.ps1` 里加 `npx playwright install chromium`；
- UIA 控件树对老 WPF / 自绘控件信息不足 → 保留 SendInput 作为 `auto` 模式的兜底；
- Codex 仍发原始 (x, y) → dispatcher 在 Playwright 上 `page.mouse.click(x, y)` 即可，无须改协议。

## 5. 结论
- **B (Playwright) 替代 80% 旧 cu/actions.ts 的职责**；
- **A (UIA) 填补剩下 20% 本地 App 场景**；
- **C (扩展) 归档备用**，等真有"用户浏览器内自动化"需求再启动。

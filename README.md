# dsh-session-delete-ng

[English](README.en.md) · 中文

一个面向 **DeepSeek Harness 0.4** 的侧栏会话删除插件。它在每个会话的 `⋯` 菜单里加一项 **删除会话**，确认后调用 DSH 0.4 的宿主删除接口，一并删掉这条会话的子代理会话、旁路对话和本地记录，并清理投影缓存与 spill 残留。

本项目基于 [GTilor/dsh-session-delete](https://github.com/GTilor/dsh-session-delete)（MIT，`dsh-session-delete-lite` 1.1.0）的 0.4 适配思路重写：去掉旧版 DSH 的 JSONL 搬移/恢复逻辑，只保留宿主删除路径，代码更小，更容易审计。

## 兼容性

| DSH 版本 | 状态 |
| --- | --- |
| `0.4.0-rc.2` | ✅ 已在本机实测：插件正常启用，侧栏菜单与宿主删除接口均可用，删除会话成功；17 项回归测试通过 |
| `>=0.4.0-rc.2 <0.5.0` | 声明支持（`0.4.0-rc.1` 请使用 `1.0.2`） |
| `<=0.3.x` | ❌ 不支持（请继续用 `dsh-session-delete-lite@1.1.0` 或更早版本） |

> 原来的 `dsh-session-delete-lite@1.0.4` 声明的兼容范围只到 `0.3.x`，在 DSH 0.4 上会被版本校验拒绝加载。本插件是给 0.4 用的替代品。升级到 0.4.0-rc.2 后无需其他改动，宿主删除 API、会话持久化能力、`webServer` 路由和侧栏菜单插槽都保持不变。

## 功能

- 侧栏每个会话的 `⋯` 菜单里多一项 **删除会话**（`⋯` 菜单是 DSH 在 `sidebar.workspaces.session.menu.item` 插槽里渲染的那一排）。
- 会话正在运行或等待用户确认时，该项置灰并提示原因。
- 确认框单独显示要删除的会话名，并提示不可恢复；失败或清理未完成时，原因留在框内，可直接 **重试删除**。
- 确认后：
  1. 再查一次会话是否空闲（运行状态、待处理交互、排队的用户消息、`workspace/session-activity` 提供者）；
  2. 关闭本进程内通过 Web 控制器打开的活会话，释放写锁；
  3. 调用宿主 `workspaceRegistry.deleteSession(sessionId)`，由宿主删除该会话及其子代理会话、旁路对话、存储记录和工作区登记；
  4. 复查会话记录与活会话确实消失；
  5. 清理 `session_projcache` 的存储域记录与 `<DSH_HOME>/storages/session_projcache/sessions/*.json`，以及 spill 目录里属于该会话的溢出工具结果（默认临时目录和自定义 spill root 都支持）；
  6. 删除的正是当前正在查看的会话时，自动切到同一工作区的新会话。
- 侧栏列表立即刷新；删除成功后顶部出现 **会话已删除** 提示。
- 界面文案自动跟随 DSH 语言（中文 / English）。

## 不支持的情况

- **SQLite 等共享存储**：插件会返回 409 并说明原因，会话与列表登记保持原样。
- **子代理会话单独删除**：只能随创建它的父会话一起删除（宿主的 `WorkspaceSessionDeleteOriginError` 会映射成可读提示）。
- **另一个进程持有写锁 / 会话仍被其他组件持有**：保留会话，返回可读原因，结束后可重试。
- **旧版 DSH（< 0.4）**：`engines.dsh` 会直接拒绝安装/加载。

## 安装

### 从 GitHub 安装（推荐，当前可用）

在 DSH 的 **插件 → 添加插件** 里粘贴：

```text
github:bingwenwen05-lab/dsh-session-delete-ng
```

或固定到 tag：

```text
github:bingwenwen05-lab/dsh-session-delete-ng#v1.0.3
```

命令行（退出桌面版后用 Web profile 示范）：

```bash
dsh plugin --profile web add github:bingwenwen05-lab/dsh-session-delete-ng#v1.0.3
```

### 从 Release 安装包安装

到 [Releases](https://github.com/bingwenwen05-lab/dsh-session-delete-ng/releases) 下载 `dsh-session-delete-ng-1.0.3.tgz`，在 **添加插件** 里填入本地路径，或：

```bash
dsh plugin --profile web add ./dsh-session-delete-ng-1.0.3.tgz
```

### npm

`dsh-session-delete-ng` 目前尚未发布到 npm；`package.json` 已按 npm 包规范写好。发布后可直接：

```text
dsh-session-delete-ng
```

装完刷新页面（或重启 DSH）生效。

### 与旧插件共存

如果你还装着 `dsh-session-delete-lite`，请先卸载或禁用它，避免两个插件同时往菜单里加「删除会话」：

```text
dsh-session-delete-lite
```

## 卸载

```bash
dsh plugin --profile web remove dsh-session-delete-ng
```

## 实现

| 文件 | 作用 |
| --- | --- |
| `index.js` | 宿主端。注册 `POST /_dsh-session-delete-ng/delete`，校验宿主认证（`auth: 'required'`，没有 peer 时向 Connection 补一次 `admit()`），检查忙闲，关闭活会话，调用 `workspaceRegistry.deleteSession`，清理旁路数据并复查。 |
| `web-agents.js` | 在隔离的 Cordis 作用域里包装会话控制器的 `agents` 注册表，保留 `create` / `resume` / `createFromData` 返回的关闭句柄，供删除时释放写锁。 |
| `client.js` | 客户端。通过 `sidebar.workspaces.session.menu.item` 与 `shell.overlay` 插槽渲染菜单项、确认框和结果提示。 |
| `cordis.patch.yml` | 插件层：为 `session-controller` 隔离 `agents` 作用域，并插入 `dsh-session-delete-ng/web-agents` 与主插件。 |

路由只接受 `POST`，请求体必须是 JSON 且 `sessionId` 匹配 `^session-[0-9a-fA-F-]{36}$`。所有删除动作都在本机完成，没有网络请求。

## 测试

```bash
npm test
```

`test/delete.test.js` 用 Node 内置的 `node:test` 和临时目录模拟 DSH 0.4 宿主（`workspaceRegistry.deleteSession`、`sessionPersistence.capabilities`、`sessions`、`storageDomain` 等），覆盖：

- 宿主准入拒绝 / Connection 缺失时失败关闭；
- 非 POST、坏 JSON、非法 sessionId；
- 经宿主 API 删除、关闭 Web agent、清理投影缓存与两种 spill root，兄弟会话不受影响；
- 忙会话（运行中、待确认、排队消息、activity 提供者）拒绝删除；
- 其他组件持有会话时保留记录；
- 共享存储与缺少宿主 API 的拒绝；
- 写锁冲突、释放超时的错误映射；
- 宿主部分失败后的重试；
- 删除后记录重新出现、旁路数据清理失败时返回 `partial`；
- 新活会话先 flush 再删除；
- 同一会话并发删除请求互斥。

## 许可与致谢

MIT。原始设计、客户端文案与部分宿主逻辑来自 [GTilor/dsh-session-delete](https://github.com/GTilor/dsh-session-delete)（作者 lvguo，MIT）；本仓库在其 1.1.0 的基础上为 DSH 0.4 重写并精简。

## 收录声明

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库并展示插件信息。

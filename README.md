# dsh-model-health（模型体检插件）

给 DSH 系客户端（X6 Harness、DeepSeek Harness）用的插件（Host + Client 双半边）：把「每个模型现在到底能不能用、多久、处于哪种异常」直接显示在界面里，并用文字颜色区分。

## 它做什么

1. 读 `$DSH_HOME/profiles/*/cordis.patch.yml` 里已配好的 provider 与 `apiKeyEnv`，从 `$DSH_HOME/.credentials.yaml` 的 `refs` 取密钥，逐个模型真发一次 `max_tokens: 1` 的 chat 请求；
2. 账号池里的模型（trae、CodeArts、AStudio、xdpool 等）不写在配置里、也没法读 cookie，插件改为通过 `ctx.llm` 服务调用对应适配器发一次最小请求 —— 登录态与令牌刷新交给适配器自己，插件只读它返回的结束帧；
3. 依据 HTTP 状态码 + 错误码判定状态，配置里的模型把结果写回 `name` 字段（配置文件有 HMR 监听，几秒内下拉框自动更新）；账号池模型是活目录，只进快照、不回写配置；
4. 提供报告页与即时刷新接口；
5. **Client 半边（client.js）**：接管输入框里的模型名标签，把状态文字染成对应颜色；并在输入框上方挂一条「模型状态」条，展开可看全部模型的彩色状态与延迟，可一键重测。没探到结果的模型也会显示灰色「未检测」，不会留空。

## 安装

### 推荐：在客户端里直接输入仓库地址

打开客户端侧栏的 **插件** → **添加插件**，在输入框里填：

```
github:YTSDS/dsh-model-health
```

（完整地址 `https://github.com/YTSDS/dsh-model-health` 等价），回车安装；装完点 **立即启用**，再重启客户端。

它是以 DSH 组合包（bundle）的形式装的：安装器把依赖写进 `profiles/<profile>/package.json`，把包名追加到 `dsh.profile.bundles`，插件行由仓库自带的 `cordis.patch.yml` 注入 —— **不需要**再手写 `insert`，也不要和手动装法混用。

- 客户端在下载前会用 `git ls-remote` 预检 GitHub 仓库；本机没装 git 时这一步会被跳过，不算失败。真正的下载走 codeload 压缩包，不依赖 git。
- 网络连不上 GitHub 时，改用压缩包地址兜底：

```
https://codeload.github.com/YTSDS/dsh-model-health/tar.gz/refs/heads/main
```

- 也可以下载仓库 zip 解压后，用本地绝对路径安装（同样走 bundle，不需要手改配置）。

### 备选：手动 junction / 拷贝

手动装法只用于开发调试：把仓库目录做成 junction 或直接拷到 `<dsh-home>/profiles/<profile>/node_modules/dsh-model-health`，**再手动**在 `cordis.patch.yml` 末尾加一条：

```yaml
- insert:
    - id: model-health
      name: dsh-model-health
```

用上面的仓库安装方式时不要再加这条，否则同一个 id 会被注册两次。

## 状态与配色

模型名里只写文字（不带圆点/表情），报告页里用文字颜色区分：

| 文字标记 | 含义 | 颜色 | 判定依据 |
| --- | --- | --- | --- |
| 正常 0.7s | 能正常返回 | 绿 #3ddc84 | HTTP 2xx 且返回体含 choices，后面是本次往返耗时 |
| 限流 | 撞到速率限制 | 黄 #ffc107 | 429 / rate limit / TPM、RPM、burst；429 先退避 1.5s 重试一次，避免并发误判 |
| 额度不足 | 免费额度或套餐额度用尽 | 橙 #ff9436 | insufficient quota / exceeded your current quota / 免费额度 |
| 积分不足 | 账户积分不够 | 橙 #ff9436 | 积分不足 / insufficient credit |
| 余额不足 | 欠费、余额不足 | 橙 #ff9436 | overdue / arrearage / 欠费 / HTTP 402 |
| Token不足 | 上下文或 token 上限打满 | 橙 #ff9436 | context length / too many tokens / max tokens |
| 未开通 | 模型没开通 | 灰 #8b94a3 | ModelNotOpen / not activated / model_error + pricingUrl |
| 超时 | 20～45 秒内没响应 | 灰 #8b94a3 | AbortController 超时 |
| 无密钥 | 配置引用的 key 不存在 | 灰 #8b94a3 | credentials.yaml 里缺对应 refs |
| 未检测 | 本次快照没覆盖到该模型 | 灰 #8b94a3 | 仅 Client 半边兜底，点「重新检测」会补测 |
| 不可用 | 模型不存在或已下线 | 红 #ff6b6b | InvalidEndpointOrModel / 404 |
| 密钥失效 | key 无效或过期 | 红 #ff6b6b | 401 / invalid api key / STS error |
| 封禁 | 账号被封或停用 | 深红 #c8402f | banned / suspended / FORBIDDEN；403 且无更明确原因 |
| 异常 | 其它错误 | 红 #ff6b6b | 兜底 |

## 接口

- `GET /api/dsh-model-health/report` —— 彩色报告页
- `GET /api/dsh-model-health/state` —— 最近一次结果 JSON（本进程没跑过时返回磁盘缓存）
- `POST /api/dsh-model-health/refresh` —— 立刻重测
- 触发文件：往 `$DSH_HOME/cache/model-health/refresh.request` 写任意内容，插件会自己发现、跑一轮并删掉（给不暴露 HTTP 的客户端用）

## 界面上显示在哪

- 输入框左下角的模型名：名字保持原色，后面的状态文字按状态上色（`conversation.input.model.label` 槽位），字重 400，不用圆点。
- 输入框上方：`▸ 模型状态 正常 N/M · 重新检测 · 更新于 hh:mm:ss`，点开是分组的彩色列表（`conversation.composer.dock` 槽位）。
- 模型下拉框本身是内置组件的纯文本列表，插件不改它，只改上面两处；下拉框里的状态文字来自写回的 `name` 字段。

## 行为与环境变量

- 启动后 25 秒自动体检一次；若 `cache/model-health/last.json` 在 2 小时内写过则跳过（避免配置热加载导致反复探测）。
- `MODEL_HEALTH_AUTO_START=0` 关闭启动探测。
- `MODEL_HEALTH_INTERVAL_MIN=30` 开启定时复检（默认关闭，因为每次写回都会触发一次配置热加载）。
- `MODEL_HEALTH_ADAPTER_TIMEOUT_MS=20000` 账号池单模型探测超时。
- `MODEL_HEALTH_ADAPTER_MAX=80` 账号池模型单轮最多探多少个。

## 已知边界

- 账号池目录里会出现 `0`、`9` 这类占位编号，不是真模型，探测必然失败；插件会跳过纯数字 id，避免刷出假的「异常」。
- 账号池模型的可用性取决于池里账号本身（可能整条通道都没登录），显示的就是当时真实结果，不做兜底美化。
- 状态是「一次快照」，不是实时监控；自动复检默认关闭，因为每次回写都会触发配置热加载。
- 已测环境：X6 Harness 23 个模型 / DeepSeek Harness 46 个模型，全部拿到真实状态，没有「未检测」残留。

## 自测

```powershell
# 语法检查
node --check index.js
node --check client.js
```

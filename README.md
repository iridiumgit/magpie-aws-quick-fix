# magpie-aws-quick-fix (AWS Quick Fix)

Magpie 供应商插件：接入**任意** Anthropic / OpenAI 兼容的第三方中转，并修掉「模型明明拿到了工具，却只回文字、声称自己没有工具 / 无法调用」的拒绝。

## 登录（GUI 里填两项）

在 Magpie → Plugins → AWS Quick Fix → 登录，选择 **「API 地址 + API Key（第三方中转，Anthropic / OpenAI 兼容）」**，填：

- **API 地址**：如 `https://llmhub.uk`（会自动补成 `/v1`）
- **API Key**：中转给的 `sk-...`

Magpie 的 auth 只存 key，所以地址会另存到 `~/.config/magpie/aws-quick-fix.json`，loader 每次读取它。
也可用命令行登录：

```sh
magpie plugin login aws-quick-fix        # 选“API 地址 + API Key”那项，依次输入地址、Key
```

另有「只填 API Key」方式，地址取插件选项 `baseURL`。

## 图片输入

两个默认模型都支持图片输入（`attachment: true`、`capabilities.input.image: true`），Magpie 会直接把你发的图片交给模型，而不是转给 vision 模型。

## 它做什么

1. 注册供应商 `aws-quick-fix`，模型默认 `aws-quick-fix/claude-opus-5-5`、`aws-quick-fix/claude-sonnet-5-5`（可用 `models` 选项替换；若账号的上游 `/v1/models` 还有 `claude-haiku-5-5`，可自行加进 `models`，默认不添加，避免在只有两个模型的账号上出现不可用模型）。
2. 请求带工具时缓冲一次上游回复：若 `stop_reason` 是 `refusal`、或正文自称不能/没有工具/没有本地命令通道、要求用户自己在客户端运行命令、或正文为空且没有 `tool_use`，就用 `tool_choice` 强制指定一个入口工具自动重发一次（Anthropic 用 `{type:"tool",name}`，OpenAI 用 `{type:"function",function:{name}}`）。
3. 重发拿到 `tool_use` 就交给客户端；重试非 2xx 时把上游错误原样返回客户端（不再用 200 + 空 body 伪装成功）；其它失败放行第一次回复；不带工具的请求一般原样流式透传（除 Opus 档位上限和图片裁剪外）。
4. 上游错误（SSE `error` 事件或非 2xx 响应）不再当成「模型拒绝工具」：按类型/状态分类，可重试的用指数退避（并尊重 `Retry-After`）原样重发当前请求体，默认最多重试 2 次；不可重试或重试用尽后把上游错误原样交给客户端，不再出现 HTTP 200 空 body。
5. **不再做事后降档**：空轮降档和重复思考降档两套自动重试已移除。改为在请求发出前做上限：模型名含 `opus` 且档位是 `xhigh`/`max` 时，直接把档位改成 `high` 再发（只发一次，不重试）；Sonnet 等其他模型不受影响。

## 选项（`magpie plugin options magpie-aws-quick-fix '<json>'`）

- `baseURL`：默认 `https://llmhub.uk`；登录里填的地址优先
- `apiKey`：key（登录后以 Magpie 保存的为准，作为兜底）
- `protocol`：`anthropic`（默认）/ `openai`
- `models`：字符串数组或 `{id,name,context,output,reasoning}` 数组；默认 Claude Opus 5.5（output 128000）与 Claude Sonnet 5.5（output 65536）
- `mode`：`auto`（默认）/ `off`
- `preferTools`：优先强制的工具名列表，默认 `["fl_bash","tool_list","tool_find","tool_search","run_code","run-code","str_replace_editor","bash","shell","exec","read","write","edit","grep","glob","search"]`（`fl_bash` 是 Windows x64 上 `dsh-flash-presets` 内置的 Bash 工具，工具名带下划线，优先于其他入口；接下来三项是发现类工具：`tool_list` 打开按需分组、`tool_find` 读 MCP 按需组 schema、`tool_search` 查找已安装但未声明的工具；请求里不存在时自动跳过）
- `directHint`（默认 true）：当请求的推理档位是 `xhigh`/`max` 时，在 system 末尾追加 `directHintText`（默认 `Answer directly without deliberating.`），减少思考（Anthropic 官方提示，效果有限）
- `defaultEffort`（默认 `high`）：请求里没有推理档位时补成 `high`；实测两家模型「不传档位」等于不思考，会静默答错，故默认补 high。设为 `false` 关闭
- `opusEffortCap`（默认 `high`）：模型名含 `opus` 的请求若档位是 `xhigh`/`max`，发出前直接改写为 `high`，不重试、不降档；设为 `false` 可关闭。其他模型（包括 Sonnet）不受影响
- `toolReminder`（默认 true）：带工具的请求在最后一条 user 消息末尾追加一段提醒（工具在用户本机执行、需要本地文件/命令时直接调用，不要声称没有本地工具或没有连接设备）；可用 `toolReminderText` 自定义，设为 `false` 关闭
- `maxImages`（默认 10）：上游 AWS Quick 单次请求最多接受 10 张图片（实测 10 张通过、11 张返回 HTTP 400），超过时保留最新的 10 张、把更早的图片块替换成文本占位后再发；设为 `0`/`false` 关闭（此时超限会由上游报 400）
- `balanceToken` / `balanceUserId`：New-API（如 llmhub.uk）查账户余额需要网站「系统访问令牌」和用户 ID；不填时自动复用 Magpie 里同主机供应商的 `balanceURL`/`balanceToken`/`New-Api-User`，再不行退回用 API Key 查 key 级额度（`/api/usage/token`）
- `balanceInherit`（默认 true）：是否允许自动复用 Magpie 同主机供应商的余额凭据；`balanceQuotaPerUnit`（默认 500000）
- `maxRetries`（默认 1）、`forceOnEmpty`（默认 true）、`nudge`（默认 true）、`nudgeText`
- `maxErrorRetries`（默认 2）：上游错误（SSE error / 429 / 5xx 等可重试错误）最多重试几次；错误重试不修改请求体
- `errorBaseMs`（默认 700）、`errorCapMs`（默认 8000）：错误重试指数退避基数与封顶（毫秒），另带 0.75–1.25 抖动；上游 `Retry-After` 更长时以它为准
- `graceMs`（默认 400）：流式文本达到 16 字后继续缓冲观察 `graceMs`，用来接住「先出文字、很快又报错」的失败并整体重试；期间收到 `message_stop` / `tool_use` 会立即放行。超过该窗口后已经发给客户端的字节无法回滚，后续错误只能透传
- `debugLog`：默认开启，写到 `~/.config/magpie/logs/aws-quick-fix.jsonl`（超过 2MB 轮转为 `.1`）；设为 `false` 或 `"off"` 关闭，也可填自定义路径。`statsFile` 默认 `~/.config/magpie/logs/aws-quick-fix-stats.json`，设为 `false` 关闭

## 测试

```sh
node --test test/*.test.mjs    # 36 pass
```

## 流式

带工具的 `stream:true` 请求是「短暂缓冲 → 尽早放行」：收到 tool_use / `message_stop` / 文本达到 16 字后再等 `graceMs` / 超过 `holdMs`（默认 15000）就把已缓冲字节原样接上上游流；只有判定为拒绝或上游错误时才中断并按上面规则重发。这样不会再让 DSH 的 streamIdleTimeoutMs（600s）把请求打成 499。

## 思路参考

拒绝话术识别与事前工具提醒的思路参考了 [magpie-AWS-Quick-bridge](https://github.com/DaBinBinah/magpie-AWS-Quick-bridge) 和 [Groveer/magpie-awsquick](https://github.com/Groveer/magpie-awsquick)（两者聊天转发部分为 GPL-3.0-only）。本插件为 MIT 许可证，未直接引入它们的文件或模块，按自己的代码结构独立实现。

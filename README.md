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

1. 注册供应商 `aws-quick-fix`，模型默认 `aws-quick-fix/claude-opus-5-5`、`aws-quick-fix/claude-sonnet-5-5`（可用 `models` 选项替换）。
2. 请求带工具时缓冲一次上游回复：若 `stop_reason` 是 `refusal`、或正文自称不能/没有工具、或正文为空且没有 `tool_use`，就用 `tool_choice` 强制指定一个入口工具自动重发一次（Anthropic 用 `{type:"tool",name}`，OpenAI 用 `{type:"function",function:{name}}`）。
3. 重发拿到 `tool_use` 就交给客户端；仍失败则原样返回第一次回复（失败放行，不阻塞）；不带工具的请求完全原样流式透传。

## 选项（`magpie plugin options magpie-aws-quick-fix '<json>'`）

- `baseURL`：默认 `https://llmhub.uk`；登录里填的地址优先
- `apiKey`：key（登录后以 Magpie 保存的为准，作为兜底）
- `protocol`：`anthropic`（默认）/ `openai`
- `models`：字符串数组或 `{id,name,context,output,reasoning}` 数组；默认 Claude Opus 5.5（output 128000）与 Claude Sonnet 5.5（output 32768）
- `mode`：`auto`（默认）/ `off`
- `preferTools`：优先强制的工具名列表，默认 `["tool_list","tool_find","tool_search","run_code","run-code","str_replace_editor","bash","shell","exec","read","write","edit","grep","glob","search"]`（前三项是发现类工具：`tool_list` 打开按需分组、`tool_find` 读 MCP 按需组 schema、`tool_search` 查找已安装但未声明的工具；请求里不存在时自动跳过）
- `directHint`（默认 true）：当请求的推理档位是 `xhigh`/`max` 时，在 system 末尾追加 `directHintText`（默认 `Answer directly without deliberating.`），减少思考（Anthropic 官方提示，效果有限）
- `emptyDowngrade`（默认 true）：流结束但没有任何可见文本/tool_use（空轮）且档位是 `xhigh`/`max` 时，自动把档位降到 `emptyEffortTo`（默认 `high`）重发一次，不强制工具
- `repeatDetect`（默认 true）：在 `xhigh`/`max` 的流式思考里检测退化重复（≥22 字整句/整行重复 3 次，或同一 6–120 字片段连续重复 6 次以上），命中后主动取消上游并降到 `emptyEffortTo` 重发一次（同一次请求内只降一档，最多 1 次）
- `balanceToken` / `balanceUserId`：New-API（如 llmhub.uk）查账户余额需要网站「系统访问令牌」和用户 ID；不填时自动复用 Magpie 里同主机供应商的 `balanceURL`/`balanceToken`/`New-Api-User`，再不行退回用 API Key 查 key 级额度（`/api/usage/token`）
- `balanceInherit`（默认 true）：是否允许自动复用 Magpie 同主机供应商的余额凭据；`balanceQuotaPerUnit`（默认 500000）
- `maxRetries`（默认 1）、`forceOnEmpty`（默认 true）、`nudge`（默认 true）、`nudgeText`、`debugLog`（路径）

## 测试

```sh
node --test test/*.test.mjs    # 14 pass
```

## 流式

带工具的 `stream:true` 请求现在是「短暂缓冲 → 尽早放行」：收到 tool_use / 16 字正常文本 / 超过 `holdMs`（默认 15000）立刻把已缓冲字节原样接上上游流；只有判定为拒绝时才中断重发。这样不会再让 DSH 的 streamIdleTimeoutMs（600s）把请求打成 499。

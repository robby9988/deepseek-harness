# 官方 DeepSeek 请求扩展钩子

[English](deepseek-llm-api-wire-extensions.md) | 中文

本文定义提供方插件通过 [`DeepSeekLlmApiExtensionRegistry`](../packages/llm/deepseek-llm-api-extensions/README.zh.md) 使用的附加请求钩子。[`llm-deepseek`](../packages/llm/llm-deepseek/README.zh.md) 将已注册贡献应用于官方 DeepSeek Messages 请求。提供方中立的 LLM 接口与 `llm-pi-ai` 使用各自的扩展约定。

## 请求标头

适配器在提供方 HTTP 请求中发送应用 `user-agent`。认证标头归所选凭据提供方所有。贡献插件可以注册额外的 `x-deepseek-harness-` 标头；注册表自身不生成任何标头值。

标头名称必须使用此前缀，后接以连字符分隔的小写 ASCII 字母和数字。注册会拒绝格式错误、重复或保留名称。标头提供方接收请求的可选 Session id 和用途。值必须包含可见 ASCII 字符，空格和制表符只能出现在字符之间。抛错的提供方或无效值会在该次请求中省略，并仅记录首次省略；同名时，凭据提供方的标头优先于已注册标头。

## 正文扩展事务

适配器先序列化完整基础正文（包括精确的 `messages`），再要求已注册提供方准备字段。提供方接收不可变正文、请求取消信号以及可选 `sessionId` 和辅助调用 `purpose`。返回 `undefined` 表示本次请求省略该字段。

准备好的 JSON 值会与提供方状态脱离，作为基础字段的顶层同级字段合并，并序列化到同一个 HTTP 正文。准备失败的贡献方在本次请求中被省略，只记录其首次失败，其余字段仍会发送；与基础字段冲突会阻止请求。合并正文无法序列化时，适配器发送不带扩展字段的基础正文并跳过接受事务。未注册贡献方的组合发送未扩展的基础正文。

配置端点返回 HTTP 2xx 后，适配器在读取 SSE 响应正文前执行已准备的 `accept()` 事务。传输失败和非 2xx 响应不会接受任何贡献。接受失败会记录日志，但不会使模型请求失败。接受仅记录端点级 HTTP 成功，并不表示 SSE 流已完成或端点已持久化扩展。

## 贡献方职责

各贡献方拥有字段语义、独立字段版本和接收方约定；注册表拥有注册与生命周期。JSON 成员顺序不具有协议含义。贡献位于 `messages`、系统提示词与工具 schema 之外，因此不改变模型可见前缀。

当前随附组合不包含 Session 日志或包清单贡献方。迁移行为与保留的历史 Session 数据见[独立版本功能删除指南](upgrade-guide/v0.2.3-alpha.3/standalone-feature-removal/guide.zh.md)。

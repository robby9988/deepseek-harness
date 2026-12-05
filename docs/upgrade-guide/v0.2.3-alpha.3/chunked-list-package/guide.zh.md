---
kind: upgrade-guide
description: dsh-chunked-list 的直接消费者必须将已退役的包依赖替换为自行维护的集合。
---
# 独立 chunked-list 包退役

[English](guide.md) | 中文

## 变更

新版本不再发布 `@deepseek-ai/dsh-chunked-list`。它唯一的产品消费者——[subagent 目录](../../../../packages/subagent/subagent/README.zh.md)——在内部维护该辅助模块。subagent 实现保留相同的不可变 64 项分块和检查点表示；现有 Session 与 projection 检查点无需迁移。

从独立包导入 `ChunkedList`、`appendChunkedList`、`iterateChunkedList` 或 `chunkedListSchema` 的外部包受到影响。`dsh-subagent` 不提供替代的公开集合导出。

## 迁移

1. 替换自定义包中的 `@deepseek-ai/dsh-chunked-list` 导入，并从 `package.json` 移除该依赖。如果独立需要此集合，将相应职责移入自己包的 API 之下。不要导入 `dsh-subagent` 的私有分块列表源码。
2. 保持自己包已有的检查点存储表示。使用现有数据和测试验证不可变追加、按插入顺序迭代以及检查点校验。
3. 重新安装依赖并对自定义包进行类型检查，确认不再导入退役包。仅消费 subagent 服务的用户无需修改配置或数据。
